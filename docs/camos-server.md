# Cameras of a CamOS server

FlyBot can manage cameras that belong to a **CamOS server** (CamOS on Ant Media Server) next to its EZVIZ cameras and the
cameras it reaches itself over AWS IoT Core. FlyBot is a **tenant** of the CamOS server and talks to it through the
CamOS Open API (`camos-ai-camera/protocol/open-api.md`); the cameras talk to the CamOS server only, with the device
protocol, which FlyBot does not use.

| Platform (`Camera.platform`) | Who talks to the camera |
|---|---|
| `ezviz` | EZVIZ Open Platform |
| `camos` | FlyBot, over AWS IoT Core and the device API |
| `camosServer` | A CamOS server; FlyBot calls its Open API and receives its webhooks |
| `kinesis` | Live view only (Kinesis Video Streams) |

## Setup

1. A CamOS admin creates a tenant for FlyBot in the CamOS console (**Tenants**) and gives you its `appId`, `secretKey`
   (shown once) and the base URL, `https://<AMS host>/CamOS/openapi/v1`. On the owner's LAN test server it is plain HTTP,
   `http://192.168.1.2:5080/CamOS/openapi/v1`: port 8443 there is the cameras' Device API (mTLS), not the Open API. Beyond the
   LAN put TLS in front. Keep the keys out of git and out of chat.
2. Set them in the server's environment (`.env.example` lists every variable):

   | Variable | Meaning |
   |---|---|
   | `CAMOS_API_URL` | Base URL up to `/openapi/v1`. Empty: the platform is off |
   | `CAMOS_APP_ID`, `CAMOS_SECRET_KEY` | The tenant's keys. The access token (7 days) is fetched and renewed by the server and never sent to a browser |
   | `CAMOS_WEBHOOK_SECRET` | The secret of the webhook below |
   | `CAMOS_WEBHOOK_TOLERANCE` | Seconds a webhook's timestamp may differ from the server's clock (default 300) |
   | `CAMOS_CATCHUP_HOURS` | How far back the hourly catch-up reads the CamOS events (default 48, at most 720) |
   | `CAMOS_TLS_VERIFY` | `false` only for a test server with a self-signed certificate; ignored when `NODE_ENV=production` |

3. Register a webhook at CamOS (Open API `POST /webhooks`) with the public HTTPS address
   `https://<FlyBot host>/api/camos-server/webhook` and the events `capture`, `app_detection`, `device.online`,
   `device.offline`, `device.activated`, `device.deactivated`, `device.settings_applied`, `location_changed`, `ota_result`,
   `tamper`, `sd_error`, `record.ready`. The secret it returns is `CAMOS_WEBHOOK_SECRET`.

The CamOS server must be reachable from FlyBot (a public HTTPS host name once FlyBot runs in the cloud) and FlyBot's webhook
address from the CamOS server. Live view off the LAN needs the CamOS live addresses (`camos.live.rtmpUrl`, `playUrl`, `whipUrl`)
set to a public host, and TURN for browsers behind NAT (`camos.turn.*`, root-only configuration). HLS needs no TURN and is
the fallback. The owner's test server is LAN-only and has neither yet; without them `POST /live` answers `503 LIVE_NOT_CONFIGURED`.

## Adding a camera

**Add camera**, platform `camosServer` (`POST /api/user/add-camera {platform: "camosServer", deviceSerial, validateCode}`):
the serial and the verification code on the camera's label go to CamOS (`POST /devices/activate`), which checks them and takes
the camera into FlyBot's tenant. FlyBot sends its own camera id as the device's `externalRef` and does not keep the code.
A serial that belongs to another account answers `409 CAMERA_TAKEN`; CamOS refusals keep their meaning: `400` wrong code,
`404` unknown serial, `409` another CamOS account, `429` too many wrong codes (with `Retry-After`).

## What FlyBot does with it

| In FlyBot | Open API call |
|---|---|
| Photo now, and the capture schedule (`captureIntervalMinutes`, polled like EZVIZ) | `POST /devices/{serial}/capture`, synchronous, up to 60 s; the photo is downloaded from the returned URL (valid 1 hour) and stored like any device photo. A camera that does not answer in time gives `409 DEVICE_OFFLINE` with `deviceCode: TIMEOUT` (a camera on 4G may be only slow): no photo this time, the next poll tries again |
| Live view | `POST /devices/{serial}/live`: a play token with WebRTC and HLS addresses, for about 10 minutes, then asked again. CamOS does not tie it to a workspace: FlyBot only calls it after checking that the viewer may watch the camera |
| SD records | `GET /devices/{serial}/sd-records` |
| Status | From webhooks and photos (no call) |
| Photos the camera takes by its own schedule | `capture` and `app_detection` webhooks carrying `data.image.url`; the image can be `null` (the camera sent none, or CamOS has no file link service): such an event stores nothing |

Webhook rules: the signature is `sha256=` + HMAC-SHA256 of `timestamp + "." + raw body` with the webhook secret; a delivery
more than 5 minutes off the clock or with a wrong signature is refused with `400`. A verified delivery is answered `200`
also when FlyBot has nothing to do with it (an unknown serial, an event it does not use); `500` is only for what is worth
sending again, such as an image that could not be fetched. The event id is the photo's capture id, so a retry stores
nothing twice. A photo that comes late keeps the time the camera took it. A `capture` event for a photo FlyBot asked for
itself a moment ago is skipped.

CamOS answers `GET /devices/{serial}` with only serial, model, name, status, online, lastSeenAt, fw, `net.ip` and
`externalRef` for now (not the `apps`, `gps`, `sd` and `capabilities` of its document): FlyBot reads `online` and nothing else.

## Missed webhooks

CamOS retries a webhook for 24 hours. For a longer outage, or a FlyBot that was down, a job (every hour, at minute 40;
"CamOS server events catch-up" in the admin pipeline monitor) reads `GET /events?since=` for the last
`CAMOS_CATCHUP_HOURS` hours, page by page, and handles each item like a delivery. It is safe to see an event twice: a photo
has its event id as capture id, a notice is claimed once per event id (the last 50 ids are kept on the camera), and a status
notice older than the camera's last one is skipped. The list is flat (`{id, serial, type, ts}` and the event's own fields,
including `image`, at the top level; no `data`, no `externalRef`), so the camera is found by its serial. CamOS signs an image
link fresh at every read, valid for an hour, so the catch-up can fetch the photos of the last 48 hours; a link that has
expired is skipped.

## Images

An image link is served by the CamOS Device API (`<camos.device.publicUrl>/device/v1/files/...`, the cameras' mTLS port), not by
the AMS web port, and answers directly. FlyBot follows redirects only to the same host (a CDN in front of it is a setting of
the CamOS admin: "device files URL"). When the CamOS server has no public URL set, `image` is `null` in events and captures
and nothing is stored. FlyBot in the cloud can download images only when that host name is public and has a trusted
certificate; the LAN test box has neither.

A camera handed to another tenant answers `403 FORBIDDEN` (or `404` when the serial is unknown); a capture that gets either
gives no photo, and the camera is marked (`device.deactivatedAt`, status offline) so the capture job stops asking for it; a
`device.deactivated` event marks it the same way and `device.activated` clears the mark. The camera stays in the owner's list:
FlyBot removes nothing by itself, the owner deletes it.

## Notices

`tamper` and `sd_error` events warn everyone who sees the camera (in the app, by email, Telegram and push, at most every 6
hours per camera) with the type `camera_fault`. `ota_result`, `device.settings_applied` and `record.ready` are kept as the
camera's last event only: FlyBot does not manage the firmware of these cameras.

## Not done yet

- A player for the WebRTC live view (the web app uses HLS).
- Camera settings (video, detections) and firmware updates through the Open API.
