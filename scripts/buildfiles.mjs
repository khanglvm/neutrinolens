// Release-candidate buildfiles for the sample scenarios. The ECU and pump images
// carry migration hazards on purpose; the robotics image is a clean QNX 8.0 image.

export const ECU_BUILD = `###############################################################################
## Brake ECU A - release candidate 2.3 (QNX SDP 8.0, AArch64, 4x Cortex-A53)
## Migrated from the SDP 7.1 image; networking and kernel lines still pending.
###############################################################################
[-optional]
[image=0x80080000]
[virtual=aarch64le,raw] boot = {
    startup-brake-ecu -v -W -D 0x401c8000^2.0.0.115200
    PATH=/proc/boot:/sbin:/bin:/usr/bin:/usr/sbin LD_LIBRARY_PATH=/proc/boot:/lib:/usr/lib:/lib/dll procnto-smp -v
}

[+script] startup-script = {
    SYSNAME=nto
    TERM=qansi
    procmgr_symlink ../../proc/boot/ldqnx-64.so.2 /usr/lib/ldqnx-64.so.2

    display_msg "Brake ECU A - QNX 8.0 RC 2.3"
    devc-serpl011 -b115200 -c48000000 -e -F -u1 0x401c8000,82
    reopen /dev/ser1

    display_msg "Starting CAN resource manager"
    canbus-mgr -d /dev/can0 -b 500000 &
    brake_ctrl -c /dev/can0 -p 50 &

    slogger2
    pipe
    random

    display_msg "Starting networking"
    io-pkt-v6-hc -d genet
    waitfor /dev/socket
    if_up -p genet0
    ifconfig genet0 192.0.2.40/24

    diag_logger -o /var/log/diag &
    sensor_fusion &
    tracelogger -w -c -f /dev/shmem/ecu.kev &

    [+session] ksh &
}

[uid=0 gid=0]
[type=link] /bin/sh=/bin/ksh
[type=link] /tmp=/dev/shmem

## C runtime
ldqnx-64.so.2=ldqnx-64.so.2
/lib/libc.so=libc.so
/lib/libgcc_s.so=libgcc_s.so
/lib/libm.so=libm.so
/lib/libslog2.so=libslog2.so

## Serial and CAN
/sbin/devc-serpl011=devc-serpl011
/usr/sbin/canbus-mgr=canbus-mgr
/usr/lib/libcan.so=libcan.so
[search=\${QNX_TARGET}/x86_64/usr/lib] /usr/lib/libcanfd.so=libcanfd.so

## Networking (carried over from 7.1)
/sbin/io-pkt-v6-hc=io-pkt-v6-hc
/lib/dll/devnp-genet.so=devnp-genet.so
/lib/dll/lsm-qnet.so=lsm-qnet.so
/lib/libsocket.so=libsocket.so
/sbin/ifconfig=ifconfig
/usr/sbin/if_up=if_up

## Brake application
[uid=0 gid=0 perms=4755] /usr/bin/brake_ctrl=brake_ctrl
/usr/bin/sensor_fusion=sensor_fusion
[+raw] /usr/bin/diag_logger=diag_logger
/usr/lib/libcan.so=../stage/aarch64le/usr/lib/libcan.so
[perms=0777] /etc/brake/calibration.conf = {
pedal_gain=1.18
abs_slip_target=0.12
}

## System services
/sbin/slogger2=slogger2
/bin/slog2info=slog2info
/sbin/pipe=pipe
/sbin/random=random
/bin/ksh=ksh
/bin/pidin=pidin
/usr/sbin/tracelogger=tracelogger
`;

export const PUMP_BUILD = `###############################################################################
## Infusion pump controller - image 4.0.0-rc1 (QNX SDP 8.0, i.MX 8M Mini)
###############################################################################
[image=0x40480000]
[virtual=aarch64le,raw] boot = {
    startup-pump-imx8mm -v -W
    PATH=/proc/boot:/bin:/usr/bin:/sbin LD_LIBRARY_PATH=/proc/boot:/lib:/usr/lib:/lib/dll procnto-smp-instr -v -n
}

[+script] startup-script = {
    procmgr_symlink ../../proc/boot/ldqnx-64.so.2 /usr/lib/ldqnx-64.so.2
    display_msg "Pump controller 4.0.0-rc1"

    devc-sermx1 -e -F -S -c80000000 -u2 0x30890000,59
    devc-sermx1 -e -F -c80000000 -u1 0x30860000,58
    reopen /dev/ser1

    pump_ctrl -m /dev/ser2 -b 4.0 &
    alarm_mgr &

    tracelogger -w -c -f /dev/shmem/pump.kev &
    nlens_probe -s 5 &

    [+session] ksh &
}

[uid=0 gid=0]
[type=link] /bin/sh=/bin/ksh
[type=link] /tmp=/dev/shmem

ldqnx-64.so.2=ldqnx-64.so.2
/lib/libgcc_s.so=libgcc_s.so
/lib/libm.so=libm.so
/lib/libslog2.so=libslog2.so

/sbin/devc-sermx1=devc-sermx1
/usr/bin/pump_ctrl=pump_ctrl
/usr/bin/alarm_mgr=alarm_mgr
[+raw] /usr/lib/libdose.so=libdose.so
/usr/bin/nlens_probe=nlens_probe
/usr/sbin/tracelogger=tracelogger
/bin/ksh=ksh
/bin/pidin=pidin
/bin/slog2info=slog2info
`;

export const ROBOT_BUILD = `###############################################################################
## 6-DOF robot controller - image 1.8.2 (QNX SDP 8.0, x86_64 industrial PC)
###############################################################################
[image=0x110000]
[virtual=x86_64,multiboot] boot = {
    startup-x86 -D8250..115200 -v
    PATH=/proc/boot:/bin:/usr/bin:/sbin:/usr/sbin LD_LIBRARY_PATH=/proc/boot:/lib:/usr/lib:/lib/dll procnto-smp-instr -v
}

[+script] startup-script = {
    procmgr_symlink ../../proc/boot/ldqnx-64.so.2 /usr/lib/ldqnx-64.so.2

    slogger2
    pipe
    random

    devc-ser8250 -e -b115200 -u1 0x3f8,4
    reopen /dev/ser1
    display_msg "Robot controller 1.8.2"

    PCI_HW_MODULE=/lib/dll/pci/pci_hw-Intel_x86.so
    pci-server -c
    waitfor /dev/pci

    io-sock -m pci -d igc
    waitfor /dev/socket 10
    if_up -p igc0
    dhcpcd -bqq

    ecat_master -i igc1 -c 1000 &
    waitfor /dev/ecat0 5
    motion_ctrl -e /dev/ecat0 -r 1000 &
    traj_planner &
    vision_node &
    nlens_probe -s 5 &

    [+session] ksh &
}

[uid=0 gid=0]
[type=link] /bin/sh=/bin/ksh
[type=link] /tmp=/dev/shmem

ldqnx-64.so.2=ldqnx-64.so.2
/lib/libc.so=libc.so
/lib/libgcc_s.so=libgcc_s.so
/lib/libm.so=libm.so
/lib/libslog2.so=libslog2.so
/lib/libsocket.so=libsocket.so
/lib/libpci.so=libpci.so
/lib/dll/pci/pci_hw-Intel_x86.so=pci/pci_hw-Intel_x86.so

/sbin/slogger2=slogger2
/sbin/pipe=pipe
/sbin/random=random
/sbin/devc-ser8250=devc-ser8250
/sbin/pci-server=pci-server
/sbin/io-sock=io-sock
/lib/dll/devs-igc.so=devs-igc.so
/lib/dll/mods-pci.so=mods-pci.so
/sbin/dhcpcd=dhcpcd
/sbin/ifconfig=ifconfig
/usr/sbin/if_up=if_up
/etc/protocols=\${QNX_TARGET}/etc/protocols
/etc/services=\${QNX_TARGET}/etc/services
/etc/hosts=\${QNX_TARGET}/etc/hosts

/usr/bin/ecat_master=ecat_master
/usr/bin/motion_ctrl=motion_ctrl
/usr/bin/traj_planner=traj_planner
/usr/bin/vision_node=vision_node
/usr/bin/nlens_probe=nlens_probe
/usr/sbin/tracelogger=tracelogger
/bin/ksh=ksh
/bin/pidin=pidin
/bin/slog2info=slog2info
`;
