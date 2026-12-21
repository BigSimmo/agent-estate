#!/bin/bash
# Keeps Dot's Paperclip event subscriptions alive server-side (josh, 21 Dec 2026: "make auto-renewal for Dot").
# ChatGPT stopped refreshing them on 20 Dec and Paperclip caps a refresh at 24 h, so Dot lost all work.
# Extends every verified, not-stopped Dot subscription on the live binding to now()+7 days.
# Installed at /opt/paperclip/services/dot-subscription-keepalive.sh.
# Undo: systemctl disable --now dot-subscription-keepalive.timer; rm this file and the unit files.
set -euo pipefail
cd /tmp
OUT=$(sudo -u postgres psql -d paperclip -tAc "
with b as (select b.id from dot_agent_bindings b join agents a on a.id=b.agent_id
           where b.provider_kind='openai_dot' and b.revoked_at is null and b.status in ('connected','ready'))
update mcp_event_subscriptions s set expires_at = now() + interval '7 days'
 where s.binding_id in (select id from b) and s.stopped_at is null and s.verified_at is not null
   and s.name='paperclip.dot.mailbox_updated' and s.expires_at < now() + interval '6 days'
returning s.id")
echo "$(date -Is) extended=$(echo -n "$OUT" | grep -c . || true)"
