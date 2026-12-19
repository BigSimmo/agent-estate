# Daily Paperclip B10 gate

For the 07:30 PC/VM run list (JOSA-1085), confirm the reviewed
`paperclip-b10-gate.mjs` is at `/opt/paperclip/services/paperclip-b10-gate.mjs`
and the existing sweeper environment is at `/etc/paperclip/paperclip.env`.
Copy `vm/services/paperclip-b10-gate.service` and `paperclip-b10-gate.timer`
to `/etc/systemd/system/`, then run:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now paperclip-b10-gate.timer
systemctl list-timers --all paperclip-b10-gate.timer
journalctl -u paperclip-b10-gate.service -n 20
```

The timer runs daily at 06:50 AWST and catches up after downtime. The journal
records PASS or FAIL with counts and issue identifiers. Exit 1 records a gate
failure while leaving the service successful. Exit 2 indicates a runtime error.

Undo with `sudo systemctl disable --now paperclip-b10-gate.timer`.
