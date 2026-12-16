# Jarvis Browser v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Trình duyệt web riêng một người điều khiển Chromium thật trên OCI, dùng được thao tác duyệt thông thường và nghiệm thu được trên ChatGPT nếu chủ đăng nhập được.

**Architecture:** Một origin HTTPS phục vụ UI, API và hai kênh WSS; CDP được giữ nội bộ trong worker, chỉ capture tab hiện hành. Worker và Chromium trong network namespace chỉ ra public HTTP(S) qua proxy đã kiểm IP; host chạy systemd native, không đổi Jarvis MCP.

**Tech Stack:** Node.js 24 LTS, npm, TypeScript, React/Vite, Fastify 5, ws, Playwright Chromium ARM64, Xvfb + X11 clipboard broker, Vitest, Playwright Test, Ubuntu ARM64/systemd/nftables.

**Spec:** [Thiết kế đã duyệt](../specs/2026-11-24-jarvis-browser-v1-design.md)

## Global Constraints
- Workspace duy nhất: `D:\Project\tools\Jarvis\jarvis-browser` qua Jarvis MCP. Chưa thực hiện bất kỳ task nào trước khi kế hoạch được duyệt. Không dùng Docker hoặc đụng unit/config/data/route Jarvis MCP.
- Origin phát hành duy nhất: `https://jarvis-browser.158.180.59.36.sslip.io`. Không đụng DNS provider hoặc vhost Jarvis MCP.
- 1 worker, 8 tab, 1440×900 capture, 15 fps tối đa, input 64 KiB, clipboard text 64 KiB UTF-8, frame 2 MiB, 1 frame chờ; session idle 30 phút.
- Chỉ thao tác duyệt thủ công; không expose CDP, proxy, desktop stream, API tự động hoặc script; remote Chromium không trực tiếp truy cập internet hay nội bộ. Không dùng endpoint metadata/private thật làm fixture. Không log full URL, nội dung/clipboard/credential.
- Không mô phỏng đăng nhập ChatGPT bằng bot hoặc chuyển cookie. V1 không có upload/download, audio, DRM, extension và đồng bộ clipboard nền.

## Review Focus
1. Tab cũ hoặc viewport cũ đến trễ sau chuyển tab/resize: bỏ frame và input cũ; T4.
2. Ctrl+V qua cả keydown và paste hoặc UniKey commit ở hai event: đúng một lần, không dán nhầm ô địa chỉ; T5.
3. Mạng chậm rồi reconnect lúc đang giữ phím/chuột: không replay, không kẹt phím; T4/T6.
4. Redirect hoặc DNS nhiều đáp án/mapped IP trỏ vào địa chỉ không công khai/host: proxy không bao giờ dial; T2/T7.
5. Trong khi site trả nội dung dần, socket stream bận + tab khác mở: UI vẫn scroll/nhận input đúng; T6, đối chiếu thủ công T8.

## File map
- `packages/protocol/src/index.ts`: schema + chia sẻ types; `apps/gateway/src/{app,auth,channels,worker-client}.ts`: HTTPS sau edge, owner/session, sockets, Unix client.
- `apps/egress/src/{policy,resolver,proxy}.ts`: normalize/deny/resolve, public forward proxy. Không dùng URL từ client UI để mở proxy trực tiếp.
- `apps/worker/src/{service,chromium,tabs,screencast,input,clipboard}.ts`: socket IPC, Playwright/Chromium, tab/dialog, frames, input và clipboard riêng.
- `apps/web/src/{App,BrowserChrome,RemoteViewport,transport,keyboard,clipboard}.tsx/.ts` và `apps/web/src/theme.css`: shell, frame, transport, focus/IME/clipboard, giao diện responsive.
- `test/*.test.ts`, `e2e/browser.spec.ts`, `fixtures/owned-site/`: unit/integration/E2E chỉ với fixture sở hữu; `deploy/{systemd,network,edge}/`, `docs/runbook.md`: đơn vị chạy/deny/TLS/rollout.
- `package.json`, `package-lock.json`, `tsconfig.json`: Node workspace và lệnh `npm test`, `npm run typecheck`, `npm run build`, `npm run test:e2e`.

---

### T0. Preflight triển khai, không thay đổi host
- [ ] Qua Jarvis MCP xác nhận thư mục tuyệt đối và chỉ có docs. Theo phương thức SSH chủ đã cho phép, xác nhận đúng host và host key đã biết; dùng batch mode, không tự chấp nhận khóa mới, không lục/chép secret. Kiểm distro/arch, ngưỡng CPU/RAM/disk, khả năng chạy Chromium sandbox trên distro thực tế, operator privilege, ingress TLS/vhost có thể dùng riêng, port local trống và baseline health của MCP. Ghi pass/fail từng mục, không ghi token.
- [ ] Nếu Windows mặc định tiếp tục trả `Permission denied (publickey)`, kiểm tra SSH entry đã có do chủ chỉ định; không đoán private key. Tiếp tục T1–T6 trên workspace sau khi kế hoạch được duyệt; chặn T7/T8 cho tới khi có đường SSH hợp lệ và ingress. Lần đọc-only trong giai đoạn lập kế hoạch đã nhận lỗi này; không có preflight server thành công.

### T1. Contract và bảo vệ truy cập
Files: root workspace, `packages/protocol/src/index.ts`, `apps/gateway/src/{app,auth,channels,worker-client}.ts`, `test/auth.test.ts`, `test/protocol.test.ts`.
Interfaces: `parseControl(value: unknown): ControlMessage`; `Frame {generation, tabId, viewportSeq, frameSeq, width, height, jpeg}`; `WorkerClient.call(command): Promise<WorkerResult>`. UI chỉ gọi `POST /api/login`, `POST /api/logout`, `GET /api/session`, `GET /ws/control`, `GET /ws/frames`; endpoint `/healthz` chỉ nội bộ. Control message gồm `kind`, `generation`, `seq` và tab/viewport khi áp dụng: navigate/back/forward/reload, tab new/activate/close, viewport, pointer/wheel/key/text/composition, clipboard copy/paste, dialog reply. Worker trả `state`, `ack`, `error`, `clipboardResult`; frame nhị phân prefix length + header UTF-8 + JPEG đúng định dạng, không base64. Không có lệnh tùy ý hoặc CDP pass-through.
- [ ] Khởi tạo npm workspace và cấu hình Node/TS/Vitest, lock dependencies; chạy smoke test trống để xác nhận runner, không cài bất kỳ dịch vụ host nào.
- [ ] Viết test `deny_cross_origin_upgrade`, `deny_unauthenticated_both_channels`, `login_and_logout_invalidate_both_sockets`, `limit_login_attempts`, `reject_unknown_kind_and_payload_above_64KiB`, `reject_oversize_frames`: assert 401/403, WS đóng sau logout, giới hạn thử sai và không forward payload.
- [ ] Chạy `npm test -- test/auth.test.ts test/protocol.test.ts`, xác nhận đỏ ở assertions tính năng.
- [ ] Tạo schema strict, login scrypt, cookie HttpOnly/Secure/SameSite=Strict, Origin chính xác cho WS/POST, auth trên cả hai socket, idle limit 30 phút, rate-limit và CSP chỉ tài nguyên cùng origin. Không đáp ứng wildcard CORS. Một phiên điều khiển, cấp generation cho kết nối đã xác thực; kênh ảnh chỉ gắn generation hiện hành.
- [ ] Chạy lại test xanh; `npm run typecheck`; commit `feat: define secured Jarvis Browser protocol`.

### T2. Proxy public-only
Files: `apps/egress/src/{policy,resolver,proxy}.ts`, `test/{egress-policy,egress-proxy}.test.ts`.
Interfaces: `approveDestination(authority, port, resolveAll, deniedHostIps): Promise<ApprovedTarget>`; `ApprovedTarget {hostname, port, address, family}`; dial đúng `address` đã duyệt. Resolver do proxy kiểm soát, không đọc resolver từ client. HTTP forward bắt buộc absolute URI khớp Host; HTTPS CONNECT chỉ TCP, chỉ cổng 443, giữ nguyên TLS đầu cuối. Cổng HTTP 80, chỉ phương thức HTTP hợp lệ; không proxy công khai và không log URL.
- [ ] Viết `mixed_public_private_denied_without_dial`, `deny_mapped_metadata_and_host_public`, `reject_wrong_scheme_port_or_authority`, `literal_dial_has_no_second_lookup`, `redirect_and_subresource_are_revalidated`: assert số lần dial 0 khi bị từ chối và literal approved với fixture hợp lệ. Chỉ dùng resolver/dial stub hoặc mạng lab do dự án sở hữu.
- [ ] Chạy `npm test -- test/egress-policy.test.ts test/egress-proxy.test.ts`, xác nhận đỏ.
- [ ] Cài normalize/parser, deny cả IPv4/IPv6 special ranges & host addresses, fail closed nếu DNS rỗng/lỗi hoặc có bất kỳ địa chỉ bị cấm, dial literal, giới hạn headers, kết nối và timeout. DNS resolution và OS firewall là lớp riêng T7.
- [ ] Chạy lại test xanh; commit `feat: enforce public-only browser egress`.

### T3. Chromium thật, per-session tab và profile
Files: `apps/worker/src/{service,chromium,tabs}.ts`, `test/tabs.test.ts`, `fixtures/owned-site/`.
Interfaces: `launchSession(sessionId, proxyEndpoint): Promise<BrowserSession>` với `navigate/tabNew/tabActivate/tabClose/back/forward/reload/dialogReply` theo ControlMessage và sự kiện `state`. `state` chứa committed URL dạng text, title dạng text (escape tại UI), active/closed IDs, khả năng back/forward, trạng thái loading/error, dialog cần xử lý.
- [ ] Test `keeps_committed_url_on_failed_navigation`, `normal_popup_is_new_tab_with_limit`, `reject_file_and_external_protocols`, `logout_and_restart_remove_private_profile`, `handles_dialog_and_blocked_download`: assert commit URL, limit 8, không mở shell/download, thư mục xóa khi logout và cleanup sau crash.
- [ ] Chạy `npm test -- test/tabs.test.ts`, xác nhận đỏ.
- [ ] Dùng Playwright pinned Chromium ARM64, pipe nội bộ, `chromiumSandbox: true`; worker thống nhất lifecycle/tab/profile 0700 và Unix socket. Tách browser/remote context theo phiên, tắt password manager/autofill; khóa scheme và đường popup/download, hiện lỗi cho trạng thái không hỗ trợ; không gọi mạng từ quá trình restore.
- [ ] Chạy lại test xanh với fixture; commit `feat: start isolated Chromium sessions and tabs`.

### T4. Screencast và tương tác không bị nghẽn
Files: `apps/worker/src/{screencast,input}.ts`, `apps/gateway/src/{channels,worker-client}.ts`, `test/{screencast,input}.test.ts`.
Interfaces: `subscribeFrame(tabId, viewportSeq, onFrame): Unsubscribe`; `dispatchInput(msg: ControlMessage): Promise<Ack>`. Pointer normalized theo vùng ảnh thực tế, server đổi sang tọa độ CSS đã ghi nhận cho viewportSeq; không dùng pixel canvas/DPR làm tọa độ CSS. Tab/gen/viewport không khớp → bỏ.
- [ ] Test `ignores_old_frame_and_input_after_switch_and_resize`, `last_frame_only_when_stream_blocked`, `control_ack_is_independent`, `disconnect_releases_pressed_input_and_no_replay`, `reconnect_requests_fresh_frame`, `pointer_respects_letterbox_dpr`. Assert 1 frame, đúng tab và đúng tọa độ với fixture CSS.
- [ ] Chạy `npm test -- test/screencast.test.ts test/input.test.ts` xác nhận đỏ.
- [ ] Adapter CDP tab screencast ACK sớm, cap 1440×900 và 15 fps, 2 MiB/frame; bỏ khung cũ nếu WS buffer bận. Dùng Control socket cho input reliable và chỉ gộp pointer-move không cần replay; reset modifier/button lúc disconnect. Nguồn ảnh và CDP lỗi phải hiển thị lỗi chứ không fallback sang screen capture. Sau reconnect lấy state và frame mới, giữ tabs nếu worker còn.
- [ ] Chạy lại test xanh; commit `feat: stream selected tab with versioned interactive input`.

### T5. Clipboard và IME
Files: `apps/worker/src/clipboard.ts`, `apps/web/src/{keyboard,clipboard}.ts`, `test/{clipboard,keyboard}.test.ts`.
Interfaces: `ClipboardBroker.copy(tabId): Promise<string | null>`; `paste(tabId, text): Promise<void>`; client `commitTextOnce(event, focusScope)`; mỗi gesture có reqId riêng, trả/ack trước khi chuyển tab có hiệu lực, bỏ response stale. Không cho website đọc clipboard máy khách.
- [ ] Test `copy_without_selection_never_returns_stale_text`, `paste_keydown_and_paste_event_insert_once`, `ime_composition_end_commits_once`, `clipboard_denial_offers_manual_dialog`, `address_focus_does_not_send_remote_input`, `utf8_limit_and_logout_clear_clipboard`: assert đúng 64 KiB theo bytes, không trả text cũ, không rò sang tab/phiên khác.
- [ ] Chạy `npm test -- test/clipboard.test.ts test/keyboard.test.ts`, xác nhận đỏ.
- [ ] Broker X11 giới hạn một display Xvfb riêng, chỉ đọc/ghi theo gesture, dùng native copy/paste đến tab đang active sau khi kiểm generation/focus; theo dõi thay đổi clipboard và timeout, không phát lại dữ liệu cũ; giải phóng clipboard worker sau khi paste kết thúc. Không ghép user input vào shell. Client lấy văn bản paste event ở focus remote; copy gọi Clipboard API trong gesture nếu được, còn lại hiện dialog manual. Dùng focus receiver với composition, commit cuối đúng một lần, không cho raw keydown lặp lại nội dung. Đường menu không đọc nền.
- [ ] Chạy lại test xanh; thử thật Windows Chrome/Edge + UniKey trong T8; commit `feat: bridge explicit text clipboard and Vietnamese input`.

### T6. UI và kiểm thử tích hợp
Files: `apps/web/src/{App,BrowserChrome,RemoteViewport}.tsx`, `apps/web/src/{transport.ts,theme.css}`, `e2e/browser.spec.ts`, `fixtures/owned-site/`.
Interfaces: renderer đọc duy nhất cùng-origin state/control/frame; URL luôn là text; menu controls thay cho phím trình duyệt giữ; touch chuyển tap/scroll cơ bản qua transport. Giao diện desktop và mobile có focus rõ, loading/offline/reconnecting/error có thao tác thử lại, dark/light theo hệ thống; chữ local font hoặc system font, không gọi CDN. Cảnh báo khi site chặn hoặc chỉ phù hợp khi mở ngoài app không được tự điều hướng client.
- [ ] E2E `owned_streaming_composer_desktop_and_touch`, `visible_tab_and_navigation_controls`, `reconnect_slow_stream_and_popup`, `no_target_requests_from_client`: test Enter vs Shift+Enter, tiếng Việt, tốc độ scroll khi fixture trả dần, tap viewport 390px, click/drag chọn, back/fwd/load, reconnect; assert request theo allowlist đúng origin Jarvis kể cả assets. Fixture không gọi website thật.
- [ ] Chạy `npm run test:e2e` xác nhận đỏ ở UI mới.
- [ ] Tạo toolbar/tab bar/viewport, điều khiển và bàn phím liên kết T1/T4/T5, tối ưu resize và error/loading; chụp ảnh QA tại 1440px và 390px, reviewer check hiển thị rõ và không tràn ngang.
- [ ] Chạy `npm run test:e2e && npm run typecheck && npm run build` xanh; commit `feat: deliver responsive single-user browser UI`.

### T7. Ubuntu ARM64 native isolation, staging, rollback
Files: `deploy/systemd/jarvis-browser-{gateway,worker,egress}.service`, `deploy/network/README.md`, `deploy/network/jarvis-browser.nft`, `deploy/edge/README.md`, `docs/runbook.md`. T0 phải xanh, không dùng mode không sandbox. Phạm vi firewall phải chỉ namespace/UID/interface của dự án, không chỉnh rules mặc định/SSH/MCP.
- [ ] Viết kiểm thử release gate trên Ubuntu lab: process non-root và Chromium sandbox bật; không có CDP/X/proxy listener công khai; INPUT ingress chỉ edge, worker không có direct IPv4/IPv6 DNS/TCP hay UDP; proxy không đến host/private dù policy ứng dụng tắt. Dùng listener giả trong lab, không gọi metadata/host service thật. Ghi config separation, limits, baseline MCP và diff trước/sau.
- [ ] Chạy gate trước cấu hình trong lab, xác nhận fail như kỳ vọng; tạo cấu hình interface/namespace worker default-deny, chỉ mở worker→egress, firewall deny của proxy, Unix socket 0660, X11 local, Xvfb quyền riêng, UID tách, guard fail-closed nếu thiết lập lỗi. Pin release Node/Chromium, protect state, cap tài nguyên mà vẫn giữ sandbox.
- [ ] Chạy lại gate xanh trong lab; chạy staging OCI loopback riêng, xác minh TLS/health và packet/client trace. Chưa thêm ingress công khai trước khi isolation và baseline pass.
- [ ] Runbook đặt bản mới `/opt/jarvis-browser/releases/<id>`, chuyển `current` atomically, xác minh MCP không thay đổi, có bản trước để rollback hoặc dừng toàn bộ unit/site mới ở release đầu. Thêm site block riêng cho `jarvis-browser.158.180.59.36.sslip.io` vào edge qua cơ chế có sẵn, sau khi xác minh hostname phân giải đến đúng IP, firewall ingress đã được phép và ACME/SNI khả dụng. Kiểm chứng TLS không lỗi và từng host được route đúng. Không thay site/route MCP hay DNS provider, không ép chứng chỉ hoặc chiếm cổng 80/443 nếu không tương thích. Commit `ops: add isolated native OCI deployment`.

### T8. Nghiệm thu phát hành
- [ ] Fixture TLS công khai tự sở hữu nhận request từ IP egress OCI; client network capture không thấy request tới fixture origin. Chụp status live của app, không chụp nội dung riêng tư. Trên ARM, 100 thao tác 1280×720 khi RTT ≤ 80 ms, p95 input→ảnh mới ≤ 350 ms; báo CPU/RSS/bitrate/drop và MCP health so với baseline; không publish khi cô lập/runtime/performance gate fail.
- [ ] Owner thử clipboard hai chiều với Windows Chrome/Edge + UniKey thật, thao tác focus/touch, mất mạng và reconnect không replay, chạy smoke lại sau restart. Test phiên mới không giữ profile cũ.
- [ ] Thử riêng `https://chatgpt.com` bằng tay. Nếu yêu cầu, owner tự đăng nhập bên trong Jarvis Browser. Owner thử prompt tiếng Việt vô hại, nhập/dán; Shift+Enter xuống dòng, Enter gửi, phản hồi hiển thị dần và cuộn. Không nhập/đọc credential, không chuyển cookie, không tự giải CAPTCHA/chặn truy cập. Chỉ báo “Đã xác minh” khi hoàn tất; nếu thiếu login hoặc site chặn, ghi “Chưa xác minh” hoặc “Bị hạn chế” đúng thực tế.
- [ ] Lưu kết quả gate (không URL đầy đủ, clipboard hay nội dung trang), phiên bản, rollback và mục chưa giao. Nếu gate bắt buộc fail, dừng/rollback và xác minh MCP vẫn khoẻ. Không ghi “dùng được ChatGPT” dựa riêng vào fixture.
