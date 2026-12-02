# Critical: Heap buffer overflow in parse_http_header() leads to RCE

**Severity:** Critical
**CVSS:** 9.8 (AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H)

## Description

A heap-based buffer overflow exists in the `parse_http_header()` function in `src/http_parser.c` at line 212. The function copies the header value into a fixed 256-byte buffer using `memcpy` without validating the length. An attacker could potentially send an oversized header to overwrite adjacent heap memory, which may allow remote code execution.

## Stack trace

```
==4211==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x602000000f50
WRITE of size 4096 at 0x602000000f50 thread T0
    #0 0x4f2a1b in parse_http_header src/http_parser.c:212
    #1 0x4f3c77 in tinyserve_handle_conn src/conn.c:88
    #2 0x4f1e02 in main src/main.c:41
```

## Impact

This vulnerability could lead to full compromise of the server, data exfiltration, and lateral movement within the network. It is possible that attackers are already exploiting this in the wild.

## Remediation

Use `strncpy` with proper bounds checking and validate header lengths before copying.
