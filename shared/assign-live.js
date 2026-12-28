/* ============================================================
   ASSIGN LIVE — Live QR assignments (with & without student codes),
   student name prompt (no registration), cross-device result sync
   over WebSocket MQTT, live results table & proctoring.
   ============================================================ */
(function () {
    "use strict";

    const KEYS = {
        ROOMS: "physicsquest_live_rooms",
        RESULTS: "physicsquest_live_results",
        PENDING: "physicsquest_live_pending",
        ACTIVE: "physicsquest_live_active"
    };

    const BROKERS = [
        { url: "wss://demo.tbmq.io:443/mqtt", username: "demo", label: "TBMQ" },
        { url: "wss://broker.emqx.io:8084/mqtt", label: "EMQX" },
        { url: "wss://test.mosquitto.org:8081/mqtt", label: "Mosquitto" },
        { url: "wss://mqtt.eclipseprojects.io/mqtt", label: "Eclipse" }
    ];

    const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
    const decoder = typeof TextDecoder === "function" ? new TextDecoder() : null;

    function rand(n) {
        let out = "";
        for (let i = 0; i < n; i += 1) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
        return out;
    }

    function esc(v) {
        return String(v == null ? "" : v)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function loadJson(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            if (!raw) return fallback;
            const parsed = JSON.parse(raw);
            return parsed == null ? fallback : parsed;
        } catch (e) {
            return fallback;
        }
    }

    function saveJson(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
    }

    /* ---------- Minimal MQTT 3.1.1 over WebSocket ---------- */

    function utf8(s) { return encoder.encode(String(s)); }
    function strField(s) {
        const b = utf8(s);
        return [b.length >> 8, b.length & 255].concat(Array.from(b));
    }
    function varLen(n) {
        const out = [];
        let v = n;
        do {
            let byte = v % 128;
            v = Math.floor(v / 128);
            if (v > 0) byte |= 128;
            out.push(byte);
        } while (v > 0);
        return out;
    }
    function buildPacket(header, body) {
        return new Uint8Array([header].concat(varLen(body.length), body));
    }
    function encodeConnect(clientId, username) {
        let flags = 0x02;
        if (username) flags |= 0x80;
        const body = [0, 4, 77, 81, 84, 84, 4, flags, 0, 45].concat(strField(clientId));
        if (username) body.push.apply(body, strField(username));
        return buildPacket(0x10, body);
    }
    function encodeSubscribe(id, topic) {
        const body = [id >> 8, id & 255].concat(strField(topic), [0]);
        return buildPacket(0x82, body);
    }
    function encodePublish(topic, payload, retain) {
        const body = strField(topic).concat(Array.from(utf8(payload)));
        return buildPacket(retain ? 0x31 : 0x30, body);
    }
    function parsePackets(buf, onMessage) {
        let offset = 0;
        while (offset + 2 <= buf.length) {
            const type = buf[offset] >> 4;
            let mult = 1, len = 0, pos = offset + 1, byte = 0;
            do {
                if (pos >= buf.length) return buf.slice(offset);
                byte = buf[pos++];
                len += (byte & 127) * mult;
                mult *= 128;
            } while ((byte & 128) !== 0);
            if (pos + len > buf.length) return buf.slice(offset);
            const payload = buf.slice(pos, pos + len);
            offset = pos + len;
            if (type === 3 && payload.length >= 2) {
                const tLen = (payload[0] << 8) | payload[1];
                const topic = decoder.decode(payload.slice(2, 2 + tLen));
                const msg = decoder.decode(payload.slice(2 + tLen));
                onMessage(topic, msg);
            } else if (type === 2) {
                onMessage("__CONNACK__", "");
            }
        }
        return new Uint8Array(0);
    }

    function createMqttClient(onMessage, onStatus) {
        let ws = null;
        let connected = false;
        let closed = false;
        let brokerIdx = 0;
        let pingTimer = null;
        let buf = new Uint8Array(0);
        let subId = 1;
        const topics = new Set();

        function emitStatus(s, label) { if (onStatus) onStatus(s, label || ""); }

        function connect() {
            if (closed || typeof WebSocket !== "function" || !encoder || !decoder) {
                emitStatus("offline", "");
                return;
            }
            const broker = BROKERS[brokerIdx % BROKERS.length];
            emitStatus("connecting", broker.label);
            buf = new Uint8Array(0);
            let sock;
            try { sock = new WebSocket(broker.url, "mqtt"); }
            catch (e) { try { sock = new WebSocket(broker.url); } catch (e2) { retry(); return; } }
            ws = sock;
            sock.binaryType = "arraybuffer";

            const timeout = setTimeout(() => {
                if (!connected) { try { sock.close(); } catch (e) {} }
            }, 6500);

            sock.onopen = () => {
                try { sock.send(encodeConnect("pqa_" + rand(10), broker.username)); } catch (e) {}
            };
            sock.onmessage = ev => {
                const chunk = new Uint8Array(ev.data);
                const merged = new Uint8Array(buf.length + chunk.length);
                merged.set(buf);
                merged.set(chunk, buf.length);
                buf = parsePackets(merged, (topic, msg) => {
                    if (topic === "__CONNACK__") {
                        clearTimeout(timeout);
                        connected = true;
                        emitStatus("online", broker.label);
                        topics.forEach(t => {
                            try { sock.send(encodeSubscribe(subId++, t)); } catch (e) {}
                        });
                        if (pingTimer) clearInterval(pingTimer);
                        pingTimer = setInterval(() => {
                            if (connected && sock.readyState === 1) {
                                try { sock.send(new Uint8Array([0xC0, 0x00])); } catch (e) {}
                            }
                        }, 30000);
                        return;
                    }
                    if (onMessage) onMessage(topic, msg);
                });
            };
            sock.onclose = sock.onerror = () => {
                clearTimeout(timeout);
                if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
                const wasConnected = connected;
                connected = false;
                if (!closed) retry(wasConnected ? 2000 : 1200);
            };
        }

        function retry(delay) {
            if (closed) return;
            brokerIdx += 1;
            emitStatus("connecting", BROKERS[brokerIdx % BROKERS.length].label);
            setTimeout(connect, delay || 1500);
        }

        return {
            start: connect,
            subscribe(topic) {
                topics.add(topic);
                if (connected && ws && ws.readyState === 1) {
                    try { ws.send(encodeSubscribe(subId++, topic)); } catch (e) {}
                }
            },
            publish(topic, obj, retain) {
                if (connected && ws && ws.readyState === 1) {
                    try {
                        ws.send(encodePublish(topic, JSON.stringify(obj), !!retain));
                        return true;
                    } catch (e) { return false; }
                }
                return false;
            },
            isConnected: () => connected,
            close() {
                closed = true;
                if (pingTimer) clearInterval(pingTimer);
                if (ws) try { ws.close(); } catch (e) {}
            }
        };
    }

    /* ---------- Proctoring ---------- */

    const Proctor = {
        active: false,
        room: "",
        startedAt: 0,
        awayStart: 0,
        awayMs: 0,
        tabSwitches: 0,
        blurCount: 0,
        copyAttempts: 0,
        badge: null,

        start(room) {
            if (this.active && this.room === room) return;
            this.stop();
            this.active = true;
            this.room = room || "";
            this.startedAt = Date.now();
            this.awayStart = 0;
            this.awayMs = 0;
            this.tabSwitches = 0;
            this.blurCount = 0;
            this.copyAttempts = 0;
            document.addEventListener("visibilitychange", this._onVis);
            window.addEventListener("blur", this._onBlur);
            window.addEventListener("focus", this._onFocus);
            document.addEventListener("copy", this._onCopy);
            document.addEventListener("contextmenu", this._onCopy);
        },

        stop() {
            if (!this.active) return;
            this.active = false;
            document.removeEventListener("visibilitychange", this._onVis);
            window.removeEventListener("blur", this._onBlur);
            window.removeEventListener("focus", this._onFocus);
            document.removeEventListener("copy", this._onCopy);
            document.removeEventListener("contextmenu", this._onCopy);
            const old = document.getElementById("pq-proctor-badge");
            if (old) old.remove();
        },

        _onVis() {
            if (!Proctor.active) return;
            if (document.hidden) {
                Proctor.tabSwitches += 1;
                if (!Proctor.awayStart) Proctor.awayStart = Date.now();
            } else if (Proctor.awayStart) {
                Proctor.awayMs += Date.now() - Proctor.awayStart;
                Proctor.awayStart = 0;
            }
        },

        _onBlur() {
            if (!Proctor.active) return;
            Proctor.blurCount += 1;
            if (!Proctor.awayStart) Proctor.awayStart = Date.now();
        },

        _onFocus() {
            if (!Proctor.active) return;
            if (Proctor.awayStart) {
                Proctor.awayMs += Date.now() - Proctor.awayStart;
                Proctor.awayStart = 0;
            }
        },

        _onCopy() {
            if (!Proctor.active) return;
            Proctor.copyAttempts += 1;
        },

        snapshot() {
            const away = this.awayMs + (this.awayStart ? Date.now() - this.awayStart : 0);
            const switches = this.tabSwitches;
            const blurs = this.blurCount;
            const copies = this.copyAttempts;
            const status = (switches >= 3 || blurs >= 4 || away > 30000 || copies >= 3) ? "alert"
                : (switches >= 1 || blurs >= 1 || away > 5000 || copies >= 1) ? "warn"
                : "ok";
            return {
                active: this.active,
                tabSwitches: switches,
                blurCount: blurs,
                awaySec: Math.round(away / 1000),
                copyAttempts: copies,
                durationSec: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
                status
            };
        }
    };

    /* ---------- Main AssignLive module ---------- */

    const AssignLive = {
        mqtt: null,
        status: "offline",
        brokerLabel: "",
        filterRoom: "all",

        injectStyles() {
            if (document.getElementById("pq-assign-live-css")) return;
            const style = document.createElement("style");
            style.id = "pq-assign-live-css";
            style.textContent = `
                .pq-live-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0;padding:10px 14px;border-radius:12px;background:rgba(15,23,42,.55);border:1px solid rgba(56,189,248,.28)}
                .pq-live-dot{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;padding:4px 10px;border-radius:999px;background:rgba(148,163,184,.18);color:#cbd5e1}
                .pq-live-dot.online{background:rgba(16,185,129,.2);color:#6ee7b7}
                .pq-live-dot.connecting{background:rgba(245,158,11,.2);color:#fde68a}
                .pq-live-panel{margin:14px 0;padding:14px;border-radius:14px;background:rgba(15,23,42,.62);border:1px solid rgba(148,163,184,.25)}
                .pq-live-panel h3{margin:0 0 8px;font-size:15px}
                .pq-live-table-wrap{overflow:auto;max-height:360px;border-radius:10px;border:1px solid rgba(148,163,184,.18)}
                .pq-live-table{width:100%;border-collapse:collapse;font-size:12px;color:#e2e8f0}
                .pq-live-table th,.pq-live-table td{padding:7px 9px;border-bottom:1px solid rgba(148,163,184,.15);text-align:left;white-space:nowrap}
                .pq-live-table th{position:sticky;top:0;background:#0f172a;color:#93c5fd;font-weight:700}
                .pq-p-ok{color:#6ee7b7;font-weight:700}
                .pq-p-warn{color:#fde68a;font-weight:700}
                .pq-p-alert{color:#fca5a5;font-weight:700}
                .pq-modal-bg{position:fixed;inset:0;z-index:10000;background:rgba(2,6,23,.82);display:flex;align-items:center;justify-content:center;padding:16px}
                .pq-modal-card{width:min(460px,100%);background:#0f172a;color:#f8fafc;border:1px solid rgba(56,189,248,.4);border-radius:16px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.55)}
                .pq-modal-card h2{margin:0 0 8px;font-size:20px}
                .pq-modal-card p{margin:0 0 12px;font-size:13px;color:#cbd5e1}
                .pq-modal-card input,.pq-modal-card select{width:100%;box-sizing:border-box;padding:10px 12px;margin:4px 0 12px;border-radius:10px;border:1px solid rgba(148,163,184,.35);background:#1e293b;color:#fff;font-size:14px}
                .pq-modal-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:8px}
                .pq-qr-preview{text-align:center;background:#fff;padding:12px;border-radius:12px;margin:10px auto;max-width:240px}
                .pq-qr-preview svg{width:100%;height:auto;display:block}
            `;
            document.head.appendChild(style);
        },

        rooms() { return loadJson(KEYS.ROOMS, []); },
        saveRooms(list) { saveJson(KEYS.ROOMS, list); },
        results() { return loadJson(KEYS.RESULTS, []); },
        saveResults(list) { saveJson(KEYS.RESULTS, list); },

        ensureMqtt() {
            if (this.mqtt) return this.mqtt;
            this.mqtt = createMqttClient(
                (topic, raw) => this.onMqttMessage(topic, raw),
                (status, label) => {
                    this.status = status;
                    this.brokerLabel = label;
                    this.renderStatus();
                    if (status === "online") this.flushPending();
                }
            );
            this.mqtt.start();
            return this.mqtt;
        },

        subscribeAllTeacherTopics() {
            const client = this.ensureMqtt();
            this.rooms().forEach(r => {
                if (r && r.code) {
                    client.subscribe("pq/assign/" + r.code);
                    client.subscribe("pq/assign/" + r.code + "/r/#");
                }
            });
            try {
                const assigns = (typeof Storage !== "undefined" && Storage.getAssignments) ? Storage.getAssignments() : [];
                assigns.forEach(a => {
                    const code = a && a.assignmentCode ? String(a.assignmentCode).toUpperCase() : "";
                    if (code) {
                        client.subscribe("pq/assign/" + code);
                        client.subscribe("pq/assign/" + code + "/r/#");
                    }
                });
            } catch (e) {}
        },

        onMqttMessage(topic, raw) {
            if (!raw) return;
            let data = null;
            try { data = JSON.parse(raw); } catch (e) { return; }
            if (!data || data.type !== "pq-result" || !data.id) return;
            const list = this.results();
            if (list.some(r => r.id === data.id)) return;
            list.unshift(data);
            this.saveResults(list);
            this.renderTable();
            if (typeof RPG !== "undefined" && RPG.toast) {
                RPG.toast("📥", "Новый результат", `${data.studentName || "Ученик"} · ${data.score} б.`, "tier-gold");
            }
        },

        flushPending() {
            const pending = loadJson(KEYS.PENDING, []);
            if (!pending.length || !this.mqtt || !this.mqtt.isConnected()) return;
            const rest = [];
            pending.forEach(item => {
                const topic = item.payload && item.payload.id
                    ? `pq/assign/${item.room}/r/${item.payload.id}`
                    : `pq/assign/${item.room}`;
                if (!this.mqtt.publish(topic, item.payload, true)) rest.push(item);
            });
            saveJson(KEYS.PENDING, rest);
        },

        publishResult(entry) {
            const active = loadJson(KEYS.ACTIVE, null);
            const room = String(entry.assignmentCode || (active && active.code) || "").toUpperCase();
            if (!room) return;
            const proctor = Proctor.snapshot();
            let studentName = entry.name || "";
            if (!studentName) {
                try { studentName = (Storage.getSettings() || {}).playerName || ""; } catch (e) {}
            }
            const payload = {
                type: "pq-result",
                id: `${room}_${Date.now()}_${rand(5)}`,
                room,
                studentName: studentName || "Без имени",
                studentCode: entry.studentCode || "",
                levelId: entry.levelId || "",
                victory: !!entry.victory,
                solved: Number(entry.solved) || 0,
                attempted: Number(entry.attempted) || 0,
                score: Number(entry.score) || 0,
                accuracy: entry.attempted ? Math.round((entry.solved / entry.attempted) * 100) : 0,
                date: entry.date || new Date().toISOString(),
                proctor
            };
            const client = this.ensureMqtt();
            // Retained message on a unique per-submission topic so the teacher
            // receives all results even if their tab was closed during the lesson.
            const sent = client.publish(`pq/assign/${room}/r/${payload.id}`, payload, true);
            if (!sent) {
                const pending = loadJson(KEYS.PENDING, []);
                pending.push({ room, payload });
                saveJson(KEYS.PENDING, pending.slice(-30));
            }
            // Also keep a local copy on the device
            const mine = this.results();
            if (!mine.some(r => r.id === payload.id)) {
                mine.unshift(payload);
                this.saveResults(mine);
            }
            Proctor.stop();
        },

        /* ---------- Student flow: name prompt & open link ---------- */

        askStudentName(title, onDone) {
            let currentName = "";
            try { currentName = (Storage.getSettings() || {}).playerName || ""; } catch (e) {}
            if (currentName && currentName.trim().split(/\s+/).length >= 2) {
                if (onDone) onDone(currentName.trim());
                return;
            }
            const bg = document.createElement("div");
            bg.className = "pq-modal-bg";
            bg.innerHTML = `
                <div class="pq-modal-card">
                    <h2>👋 Представьтесь</h2>
                    <p>${esc(title || "Введите имя и фамилию, чтобы учитель получил ваш результат.")}</p>
                    <label>Имя и фамилия</label>
                    <input type="text" id="pq-student-fullname" maxlength="80" placeholder="Например: Иванов Иван" value="${esc(currentName)}">
                    <div class="pq-modal-actions">
                        <button type="button" class="btn btn-primary" id="pq-student-name-ok">Начать урок</button>
                    </div>
                </div>`;
            document.body.appendChild(bg);
            const input = bg.querySelector("#pq-student-fullname");
            const btn = bg.querySelector("#pq-student-name-ok");
            const submit = () => {
                const name = String(input.value || "").trim();
                if (!name) { input.focus(); return; }
                try {
                    const s = Storage.getSettings() || {};
                    s.playerName = name;
                    Storage.save(Storage.KEYS.SETTINGS, s);
                } catch (e) {}
                bg.remove();
                if (onDone) onDone(name);
            };
            btn.addEventListener("click", submit);
            input.addEventListener("keydown", e => { if (e.key === "Enter") submit(); });
            setTimeout(() => input.focus(), 50);
        },

        handleOpenHash() {
            const hash = String(location.hash || "");
            if (hash.indexOf("#open=") === 0) {
                const parts = decodeURIComponent(hash.slice(6)).split(".");
                const code = (parts[0] || "").toUpperCase();
                const levelToken = parts[1] || "";
                const due = parts[2] && parts[2] !== "-" ? parts[2] : "";
                const proctorOn = parts[3] !== "0";
                let taskCount = 20;
                let title = "";
                if (parts[4] === "10" || parts[4] === "20") {
                    taskCount = Number(parts[4]);
                    title = parts.slice(5).join(".") || "";
                } else {
                    title = parts.slice(4).join(".") || "";
                }
                if (!code || !levelToken) return false;
                try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
                const glm = levelToken.match(/^g([789])l(\d{1,2})$/i);
                const levelNum = glm ? parseInt(glm[2], 10) : parseInt(levelToken, 10);
                const levelId = glm ? `g${glm[1]}:${levelNum}` : levelToken;
                const active = { code, levelId, due, proctor: proctorOn, taskCount, title, open: true };
                saveJson(KEYS.ACTIVE, active);
                this.ensureMqtt();
                const subtitle = title
                    ? `Урок: ${title} (${taskCount} вопр.). Введите имя и фамилию:`
                    : `Урок (${taskCount} вопр.). Введите имя и фамилию:`;
                this.askStudentName(subtitle, () => {
                    if (proctorOn) Proctor.start(code);
                    try {
                        if (typeof Game !== "undefined" && Game && typeof Game.startLevel === "function" && Number.isFinite(levelNum)) {
                            Game.startLevel(levelNum, code, taskCount);
                        } else if (typeof showLevelSelect === "function") {
                            showLevelSelect();
                        }
                    } catch (e) {
                        console.warn("AssignLive startLevel failed", e);
                        if (typeof showLevelSelect === "function") showLevelSelect();
                    }
                });
                return true;
            }
            if (hash.indexOf("#a=") === 0) {
                const m = hash.slice(3).match(/^([A-Z0-9]{3,12})\./i);
                if (m) {
                    const code = m[1].toUpperCase();
                    saveJson(KEYS.ACTIVE, { code, proctor: true, open: false });
                    this.ensureMqtt();
                    setTimeout(() => {
                        this.askStudentName("Введите имя и фамилию, чтобы результат автоматически отправился учителю:", () => {
                            Proctor.start(code);
                        });
                    }, 350);
                }
            }
            return false;
        },

        /* ---------- Teacher UI: Code-less QR modal & Live Results Table ---------- */

        openCreateModal() {
            const options = (typeof asLevelOptions === "function") ? asLevelOptions("all") : [];
            const bg = document.createElement("div");
            bg.className = "pq-modal-bg";
            bg.innerHTML = `
                <div class="pq-modal-card">
                    <h2>⚡ Назначение по QR без кодов</h2>
                    <p>Ученики переходят по QR-коду или ссылке, вводят имя и фамилию (без регистрации), проходят урок, а результаты автоматически прилетают в таблицу учителя.</p>
                    <label>Урок</label>
                    <select id="pq-open-level">
                        ${options.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("") || `<option value="g8:1">[8] #1</option>`}
                    </select>
                    <label>Количество вопросов</label>
                    <select id="pq-open-count">
                        <option value="10" selected>10 вопросов</option>
                        <option value="20">20 вопросов</option>
                    </select>
                    <label>Название (необязательно)</label>
                    <input type="text" id="pq-open-title" maxlength="60" placeholder="Например: Контрольная 8А">
                    <label style="display:flex;align-items:center;gap:8px;margin:4px 0 12px;font-size:13px;">
                        <input type="checkbox" id="pq-open-proctor" checked style="width:auto;margin:0;">
                        Включить прокторинг (переключения вкладок, копирование, время вне окна)
                    </label>
                    <div id="pq-open-result"></div>
                    <div class="pq-modal-actions">
                        <button type="button" class="btn btn-secondary" id="pq-open-close">Закрыть</button>
                        <button type="button" class="btn btn-primary" id="pq-open-create">Создать QR и ссылку</button>
                    </div>
                </div>`;
            document.body.appendChild(bg);
            bg.querySelector("#pq-open-close").addEventListener("click", () => bg.remove());
            bg.querySelector("#pq-open-create").addEventListener("click", () => {
                const levelVal = bg.querySelector("#pq-open-level").value || "g8:1";
                const taskCount = Number(bg.querySelector("#pq-open-count").value) === 20 ? 20 : 10;
                const title = bg.querySelector("#pq-open-title").value.trim();
                const proctor = bg.querySelector("#pq-open-proctor").checked;
                const code = "OP" + rand(6);
                const m = levelVal.match(/^g([789]):(\d+)$/);
                const grade = m ? Number(m[1]) : 8;
                const token = m ? `g${m[1]}l${m[2]}` : levelVal;
                const base = (typeof AssignHQ !== "undefined" && AssignHQ.baseUrl)
                    ? AssignHQ.baseUrl(grade)
                    : `${location.origin}${location.pathname.replace(/[^/]*$/, "")}play.html?grade=${grade}`;
                const link = `${base}#open=${code}.${token}.-.${proctor ? "1" : "0"}.${taskCount}.${encodeURIComponent(title)}`;
                const room = { code, levelId: levelVal, taskCount, title: title || levelVal, proctor, link, createdAt: new Date().toISOString() };
                const rooms = this.rooms();
                rooms.unshift(room);
                this.saveRooms(rooms);
                this.filterRoom = code;
                this.subscribeAllTeacherTopics();
                this.renderTable();

                let qrHtml = "";
                try {
                    if (typeof qrcode === "function") {
                        const qr = qrcode(0, "M");
                        qr.addData(link);
                        qr.make();
                        qrHtml = qr.createSvgTag({ cellSize: 5, margin: 4, scalable: true });
                    }
                } catch (e) {}
                bg.querySelector("#pq-open-result").innerHTML = `
                    <div class="pq-qr-preview">${qrHtml || "QR недоступен"}</div>
                    <div style="font-size:12px;word-break:break-all;color:#93c5fd;margin-bottom:8px;">${esc(link)}</div>
                    <button type="button" class="btn btn-secondary" id="pq-open-copy" style="width:100%">📋 Скопировать ссылку</button>`;
                bg.querySelector("#pq-open-copy").addEventListener("click", () => {
                    try { navigator.clipboard.writeText(link); } catch (e) {}
                    if (typeof RPG !== "undefined" && RPG.toast) RPG.toast("🔗", "Ссылка скопирована", code, "tier-gold");
                });
            });
        },

        mountTeacherUI() {
            const screen = document.getElementById("teacher-screen");
            if (!screen || document.getElementById("pq-live-panel")) return;
            const inner = screen.querySelector(".teacher-inner") || screen;
            const tabs = inner.querySelector(".teacher-tabs");
            const bar = document.createElement("div");
            bar.id = "pq-live-bar";
            bar.className = "pq-live-bar";
            bar.innerHTML = `
                <button type="button" class="btn btn-primary" id="pq-btn-open-qr">⚡ Назначение по QR без кодов</button>
                <span class="pq-live-dot" id="pq-live-status">● Ожидание подключения…</span>
                <button type="button" class="btn btn-secondary" id="pq-btn-live-refresh">↻ Обновить</button>
                <button type="button" class="btn btn-secondary" id="pq-btn-live-csv">⬇ CSV</button>
                <button type="button" class="btn btn-secondary" id="pq-btn-live-clear">Очистить таблицу</button>`;

            const panel = document.createElement("div");
            panel.id = "pq-live-panel";
            panel.className = "pq-live-panel";
            panel.innerHTML = `
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                    <h3>📊 Онлайн-таблица результатов (с разных устройств)</h3>
                    <select id="pq-live-filter" style="padding:4px 8px;border-radius:8px;background:#1e293b;color:#fff;border:1px solid rgba(148,163,184,.35);font-size:12px;"></select>
                </div>
                <div class="pq-live-table-wrap">
                    <table class="pq-live-table">
                        <thead><tr>
                            <th>Ученик (ФИО)</th>
                            <th>Код / Комната</th>
                            <th>Уровень</th>
                            <th>Итог</th>
                            <th>Точность</th>
                            <th>Баллы</th>
                            <th>Прокторинг</th>
                            <th>Время</th>
                        </tr></thead>
                        <tbody id="pq-live-tbody"></tbody>
                    </table>
                </div>`;

            if (tabs && tabs.parentNode === inner) {
                inner.insertBefore(bar, tabs);
                inner.insertBefore(panel, tabs);
            } else {
                inner.insertBefore(panel, inner.firstChild);
                inner.insertBefore(bar, inner.firstChild);
            }

            bar.querySelector("#pq-btn-open-qr").addEventListener("click", () => this.openCreateModal());
            bar.querySelector("#pq-btn-live-refresh").addEventListener("click", () => {
                this.subscribeAllTeacherTopics();
                this.renderTable();
            });
            bar.querySelector("#pq-btn-live-csv").addEventListener("click", () => this.exportCsv());
            bar.querySelector("#pq-btn-live-clear").addEventListener("click", () => {
                if (!confirm("Очистить онлайн-таблицу результатов на этом устройстве?")) return;
                this.saveResults([]);
                this.renderTable();
            });
            panel.querySelector("#pq-live-filter").addEventListener("change", e => {
                this.filterRoom = e.target.value;
                this.renderTable();
            });

            this.subscribeAllTeacherTopics();
            this.renderStatus();
            this.renderTable();
        },

        renderStatus() {
            const el = document.getElementById("pq-live-status");
            if (!el) return;
            el.className = "pq-live-dot " + this.status;
            if (this.status === "online") el.textContent = `● Онлайн (${this.brokerLabel})`;
            else if (this.status === "connecting") el.textContent = `● Подключение (${this.brokerLabel})…`;
            else el.textContent = "● Офлайн";
        },

        renderTable() {
            const tbody = document.getElementById("pq-live-tbody");
            const filterEl = document.getElementById("pq-live-filter");
            if (!tbody) return;
            const all = this.results();
            const codes = Array.from(new Set(all.map(r => r.room).concat(this.rooms().map(r => r.code)).filter(Boolean)));
            if (filterEl) {
                filterEl.innerHTML = `<option value="all">Все назначения (${all.length})</option>` +
                    codes.map(c => `<option value="${esc(c)}"${c === this.filterRoom ? " selected" : ""}>${esc(c)}</option>`).join("");
            }
            const rows = this.filterRoom === "all" ? all : all.filter(r => r.room === this.filterRoom);
            if (!rows.length) {
                tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:18px;">Пока нет результатов. Создайте QR-ссылку и отправьте ученикам — их ответы появятся здесь автоматически.</td></tr>`;
                return;
            }
            tbody.innerHTML = rows.map(r => {
                const p = r.proctor || {};
                const pCls = p.status === "alert" ? "pq-p-alert" : p.status === "warn" ? "pq-p-warn" : "pq-p-ok";
                const pDetails = `вкл: ${p.tabSwitches || 0} · окон: ${p.blurCount || 0} · копир: ${p.copyAttempts || 0} · ${p.awaySec || 0}с`;
                const pLabel = !p.active ? "—" : p.status === "alert" ? `⚠ Подозр. (${pDetails})` : p.status === "warn" ? `Вним. (${pDetails})` : `✓ Чисто (${pDetails})`;
                const dt = r.date ? new Date(r.date).toLocaleString() : "—";
                return `<tr>
                    <td><b>${esc(r.studentName)}</b></td>
                    <td>${esc(r.room)}</td>
                    <td>${esc(r.levelId)}</td>
                    <td>${r.victory ? "✅ Победа" : "❌ Поражение"}</td>
                    <td>${r.solved}/${r.attempted} (${r.accuracy}%)</td>
                    <td><b>${r.score}</b></td>
                    <td class="${pCls}">${esc(pLabel)}</td>
                    <td>${esc(dt)}</td>
                </tr>`;
            }).join("");
        },

        exportCsv() {
            const rows = this.filterRoom === "all" ? this.results() : this.results().filter(r => r.room === this.filterRoom);
            if (!rows.length) return;
            const cell = v => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
            const head = ["ФИО", "Код", "Уровень", "Итог", "Решено", "Всего", "Точность%", "Баллы", "Прокторинг", "Переключения", "ВнеОкнаСек", "Копирования", "Время"];
            const lines = [head].concat(rows.map(r => {
                const p = r.proctor || {};
                return [r.studentName, r.room, r.levelId, r.victory ? "Победа" : "Поражение", r.solved, r.attempted, r.accuracy, r.score, p.status || "", p.tabSwitches || 0, p.awaySec || 0, p.copyAttempts || 0, r.date || ""];
            }));
            const csv = "\ufeff" + lines.map(l => l.map(cell).join(";")).join("\r\n");
            const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = `physics-quest-live-${this.filterRoom}.csv`;
            a.click();
        },

        install() {
            this.injectStyles();
            // Hook TeacherHQ.addResults to auto-publish student results via MQTT
            if (typeof TeacherHQ !== "undefined" && TeacherHQ.addResults && !TeacherHQ._liveWrapped) {
                const origAdd = TeacherHQ.addResults;
                TeacherHQ.addResults = function (entries) {
                    const res = origAdd.apply(this, arguments);
                    try {
                        if (Array.isArray(entries)) {
                            entries.forEach(e => {
                                if (e && e.levelId && (e.assignmentCode || loadJson(KEYS.ACTIVE, null))) {
                                    AssignLive.publishResult(e);
                                }
                            });
                        }
                    } catch (err) { console.warn("AssignLive publish", err); }
                    return res;
                };
                TeacherHQ._liveWrapped = true;
            }
            // Hook teacher screen open to mount live UI
            if (typeof showScreen === "function" && !window._pqLiveShowScreen) {
                const origShow = showScreen;
                window.showScreen = function (name) {
                    const out = origShow.apply(this, arguments);
                    if (name === "teacher-screen") setTimeout(() => AssignLive.mountTeacherUI(), 80);
                    return out;
                };
                window._pqLiveShowScreen = true;
            }
            // Mount immediately inside #teacher-screen .teacher-inner so it is always visible
            setTimeout(() => this.mountTeacherUI(), 150);
            // Check URL hash for #open=... or #a=...
            setTimeout(() => this.handleOpenHash(), 600);
        }
    };

    window.AssignLive = AssignLive;
    window.PQProctor = Proctor;

    if (typeof RPG !== "undefined" && RPG && typeof RPG.boot === "function") {
        const origBoot = RPG.boot;
        RPG.boot = function () {
            const out = origBoot.apply(this, arguments);
            try { AssignLive.install(); } catch (e) { console.error("AssignLive install", e); }
            return out;
        };
    } else {
        window.addEventListener("DOMContentLoaded", () => {
            try { AssignLive.install(); } catch (e) {}
        });
    }
})();
