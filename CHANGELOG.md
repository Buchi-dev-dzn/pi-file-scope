# Changelog

## [0.1.0] - 2026-12-07

- First public release.
- `/file-scope` command with `on`, `off`, `ro`, `rw`, `revoke`, `status`, and a keyboard picker.
- While ON, only Pi's built-in `read`, `write`, and `edit` tools run, and only on granted canonical paths inside the project; every other AI tool call is blocked.
- Grants are in memory only and reset to OFF on startup, `/reload`, and every session switch.
