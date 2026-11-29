#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/bin
trap 'busybox poweroff -f' EXIT
mount -t devtmpfs devtmpfs /dev
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t tmpfs -o mode=1777 tmpfs /tmp
mount -t tmpfs -o mode=0700,uid=1000,gid=1000 tmpfs /out
test -c /dev/hvc0
exec </dev/null >/dev/hvc0 2>&1
modprobe vmw_vsock_virtio_transport
ip link set lo up
python3 /eval/vm_init.py
sync
