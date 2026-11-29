import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const bundle = join("dist", "eval-vm");
const helper = join(bundle, "gwprobe-eval-vm");
const options = { stdio: "inherit" };
mkdirSync(bundle, { recursive: true });
execFileSync("docker", ["build", "--platform", "linux/arm64", "-f", "eval/Dockerfile.vm", "--target", "bundle", "--output", `type=local,dest=${bundle}`, "eval"], options);
execFileSync("xcrun", ["swiftc", "-target", "arm64-apple-macos12.0", "-O", "scripts/eval-vm.swift", "-o", helper], options);
execFileSync("codesign", ["--force", "--sign", "-", "--entitlements", "scripts/virtualization.entitlements.plist", helper], options);
