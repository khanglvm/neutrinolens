# Build nlens_probe for QNX 8.0 (aarch64le or x86_64)
# Requires QNX SDP 8.0 environment sourced: source ~/qnx800/qnxsdp-env.sh

ARCH ?= aarch64le
CC := qcc
CFLAGS := -Vgcc_nto$(ARCH) -O2 -Wall -Wextra -Werror
LDFLAGS := -lslog2

TARGET := nlens_probe_$(ARCH)

.PHONY: all clean

all: $(TARGET)

$(TARGET): nlens_probe.c
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

clean:
	rm -f nlens_probe_aarch64le nlens_probe_x86_64
