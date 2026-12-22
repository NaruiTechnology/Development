"""Run once on the VirtualBox host with the destination VM powered off."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess


def configure(vm, serial, run):
    if not re.fullmatch(r"C3-[0-9]{8}T[0-9]{6}Z", serial):
        raise ValueError("Specify the exact Glasgow C3 serial, e.g. C3-20251207T145552Z")
    if not vm.strip() or vm.lower() == "global" or vm.startswith("-"):
        raise ValueError("Supply a specific VirtualBox VM name or UUID")
    name = "Iobeam Glasgow " + serial
    info = run("showvminfo", vm, "--machinereadable")
    if 'VMState="poweroff"' not in info.splitlines():
        raise ValueError("Power off the target VM before installing the USB filter.")
    if not re.search(r'^(?:usb|ohci|ehci|xhci)="on"$', info, re.M | re.I):
        raise ValueError("Enable the VM USB controller in VirtualBox settings first.")
    # VBoxManage reports one-based filter numbers but accepts zero-based indices.
    indices = re.findall(r'^USBFilterName(\d+)="' + re.escape(name) + '"$', info, re.M)
    if len(indices) > 1:
        raise ValueError("Duplicate managed filters. Review the VM USB settings.")
    action, index = ("modify", str(int(indices[0]) - 1)) if indices else ("add", "0")
    run("usbfilter", action, index, "--target", vm, "--name", name,
        "--active", "yes", "--vendorid", "20b7", "--productid", "9db1",
        "--serialnumber", serial, "--remote", "no")
    return name


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("vm", help="VirtualBox VM name or UUID")
    parser.add_argument("serial", help="Exact serial of the dedicated C3 board")
    args = parser.parse_args()
    executable = shutil.which("VBoxManage")
    if not executable:
        for path in (Path(os.environ.get("ProgramFiles", r"C:\Program Files")) /
                     "Oracle/VirtualBox/VBoxManage.exe",
                     Path("/Applications/VirtualBox.app/Contents/MacOS/VBoxManage")):
            if path.is_file():
                executable = str(path)
                break
    if not executable:
        parser.error("Run this script on the VirtualBox host with VBoxManage installed.")

    def run(*arguments):
        return subprocess.check_output([executable, *arguments], text=True, errors="replace")

    try:
        name = configure(args.vm, args.serial, run)
    except (ValueError, subprocess.CalledProcessError) as error:
        parser.error(str(error))
    print(f"Installed {name} on {args.vm}. Start the VM and check lsusb -d 20b7:9db1.")


if __name__ == "__main__":
    main()
