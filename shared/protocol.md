# Remote Control Protocol Specification

## 1. Compact Signed Ticket (CF Worker -> ECS Relay)

Format: `<base64url(json_payload)>.<base64url(HMAC-SHA256(RELAY_SECRET, base64url(json_payload)))>`

### Agent Ticket Payload (`kind: "agent"`)
```json
{
  "kind": "agent",
  "device_id": "dev_xxxxxxxx",
  "owner_id": "usr_xxxx",
  "name": "My-PC",
  "exp": 1798500000
}
```

### Client Ticket Payload (`kind: "client"`)
```json
{
  "kind": "client",
  "session_id": "ses_xxxxxxxx",
  "device_id": "dev_xxxxxxxx",
  "user_id": "usr_xxxx",
  "mode": "full",
  "exp": 1798450000
}
```

## 2. TURN Time-Limited Credentials (RFC 5389 / coturn REST)
- `username = "<unix_expiry>:<user_id>"`
- `credential = Base64(HMAC-SHA1(TURN_SECRET, username))`
- Relay verifies `unix_expiry > now` and returns `turn.GenerateAuthKey(username, realm, credential)`.

## 3. WSS Signaling Messages (JSON)

Common envelope:
```json
{
  "type": "offer | answer | ice | session_start | session_end | peer_ready | status | heartbeat | term_fallback | error",
  "session_id": "ses_xxxxxxxx",
  "device_id": "dev_xxxxxxxx",
  "payload": {}
}
```

- Agent connects to `wss://<relay>/ws/agent?token=<agent_ticket>`
  - Sends `status` with system info (`os`, `arch`, `hostname`, `has_display`, `screens`, `cpu_cores`, `mem_mb`, `ip_local`, `agent_version`, `has_ffmpeg`).
  - Periodically sends `heartbeat`.
- Client connects to `wss://<relay>/ws/client?token=<client_ticket>`
  - Relay validates device online, notifies agent with `session_start` (includes `session_id`, `mode`, `ice_servers`), notifies client with `peer_ready` (includes device `sysinfo`).
  - Browser creates `RTCPeerConnection` and DataChannels (`control`, `video`, `terminal`), sends `offer` -> Relay forwards to Agent -> Agent replies `answer` -> mutual `ice` exchange.
  - On disconnect of either side, Relay sends `session_end` to the other side.

## 4. WebRTC Channels

1. **VideoTrack (`h264`)**: Optional H.264 Annex-B video track when `ffmpeg` encoder is active.
2. **DataChannel `video` (unordered or ordered binary)**: Fallback/native frame stream.
   - Binary frame format: `[4-byte magic "RF01"][4-byte frame_id uint32 BE][2-byte width uint16 BE][2-byte height uint16 BE][2-byte chunk_idx uint16 BE][2-byte chunk_total uint16 BE][1-byte codec: 1=jpeg][payload...]`
   - Single-chunk frames have `chunk_idx=0, chunk_total=1`.
3. **DataChannel `control` (ordered JSON)**:
   - Client -> Agent:
     - `{"t":"video_cfg","mode":"auto|h264|jpeg","fps":15,"quality":60,"scale":0.75,"display":0,"enabled":true}`
     - `{"t":"mouse_move","x":0.5,"y":0.5}` (normalized 0..1)
     - `{"t":"mouse_btn","btn":"left|right|middle","down":true,"x":0.5,"y":0.5}`
     - `{"t":"mouse_wheel","dx":0,"dy":-120}`
     - `{"t":"key","code":"KeyA","key":"a","down":true,"ctrl":false,"alt":false,"shift":false,"meta":false}`
     - `{"t":"hotkey","keys":["ctrl","alt","del"]}`
     - `{"t":"clipboard_set","text":"..."}`
     - `{"t":"ping","ts":1700000000000}`
   - Agent -> Client:
     - `{"t":"video_info","engine":"h264|jpeg","width":1920,"height":1080,"fps":15}`
     - `{"t":"pong","ts":1700000000000}`
     - `{"t":"error","msg":"..."}`
4. **DataChannel `terminal` (ordered JSON / UTF-8)**:
   - Client -> Agent:
     - `{"t":"open","cols":120,"rows":32,"shell":""}`
     - `{"t":"in","data":"ls -la\r"}`
     - `{"t":"resize","cols":140,"rows":40}`
     - `{"t":"close"}`
   - Agent -> Client:
     - `{"t":"out","data":"..."}` (UTF-8 or base64 with `"b64":true`)
     - `{"t":"exit","code":0}`
