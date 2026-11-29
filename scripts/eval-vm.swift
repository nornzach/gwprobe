import Darwin
import Foundation
import Virtualization

final class Guest: NSObject, VZVirtualMachineDelegate, VZVirtioSocketListenerDelegate {
    private let relayPort: UInt16
    private let capacity = DispatchSemaphore(value: 16)

    init(relayPort: UInt16) {
        self.relayPort = relayPort
    }

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        exit(EXIT_SUCCESS)
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        fputs("Virtualization stopped: \(error.localizedDescription)\n", stderr)
        exit(EXIT_FAILURE)
    }

    func listener(_ listener: VZVirtioSocketListener, shouldAcceptNewConnection connection: VZVirtioSocketConnection, from socketDevice: VZVirtioSocketDevice) -> Bool {
        guard capacity.wait(timeout: .now()) == .success else { return false }
        DispatchQueue.global().async { [self] in
            defer { capacity.signal() }
            let host = socket(AF_INET, SOCK_STREAM, 0)
            guard host >= 0 else { return }
            defer { close(host) }
            let guest = connection.fileDescriptor
            var noSigPipe: Int32 = 1
            for descriptor in [host, guest] {
                setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
            }
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = relayPort.bigEndian
            address.sin_addr.s_addr = UInt32(INADDR_LOOPBACK).bigEndian
            let result = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(host, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            }
            guard result == 0 else {
                shutdown(guest, SHUT_RDWR)
                return
            }
            DispatchQueue.concurrentPerform(iterations: 2) { direction in
                if direction == 0 { pump(guest, to: host) }
                else { pump(host, to: guest) }
            }
            withExtendedLifetime(connection) {}
        }
        return true
    }

    private func pump(_ source: Int32, to destination: Int32) {
        var buffer = [UInt8](repeating: 0, count: 65536)
        defer { shutdown(destination, SHUT_WR) }
        loop: while true {
            let count = read(source, &buffer, buffer.count)
            if count < 0 && errno == EINTR { continue }
            if count <= 0 { break }
            var offset = 0
            while offset < count {
                let written = buffer.withUnsafeBytes { write(destination, $0.baseAddress! + offset, count - offset) }
                if written < 0 && errno == EINTR { continue }
                if written <= 0 { break loop }
                offset += written
            }
        }
    }
}

let args = CommandLine.arguments
guard args.count == 5, let relayPort = UInt16(args[3]), relayPort > 0,
    args[4].utf8.count <= 1024, args[4].range(of: #"^[a-zA-Z0-9_-]+$"#, options: .regularExpression) != nil else {
    fputs("Usage: gwprobe-eval-vm <kernel> <root-disk> <relay-port> <job-base64url>\n", stderr)
    exit(EXIT_FAILURE)
}

let boot = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: args[1]))
boot.commandLine = "console=hvc0 loglevel=4 root=/dev/vda rootfstype=squashfs rootwait ro init=/gwprobe-init panic=0 gwprobe.job=\(args[4])"
let disk = try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: args[2]), readOnly: true)
let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
serial.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil, fileHandleForWriting: .standardOutput)
let config = VZVirtualMachineConfiguration()
config.bootLoader = boot
config.cpuCount = 2
config.memorySize = 2 * 1024 * 1024 * 1024
config.serialPorts = [serial]
config.socketDevices = [VZVirtioSocketDeviceConfiguration()]
config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment: disk)]
config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
try config.validate()

let vm = VZVirtualMachine(configuration: config)
let guest = Guest(relayPort: relayPort)
vm.delegate = guest
let listener = VZVirtioSocketListener()
listener.delegate = guest
(vm.socketDevices.first as! VZVirtioSocketDevice).setSocketListener(listener, forPort: 19554)
vm.start { result in
    if case let .failure(error) = result {
        fputs("Cannot start Virtualization: \(error.localizedDescription)\n", stderr)
        exit(EXIT_FAILURE)
    }
}
withExtendedLifetime((vm, guest, listener)) {
    RunLoop.main.run()
}
