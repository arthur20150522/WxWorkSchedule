import { wxBridge } from './wxBridge.js';
import { pushNotify } from './pushNotify.js';
import { getQrViewUrl } from './qrRelay.js';
let online = false;
let loginTime = null;
let wasKickedNotified = false;
// One offline notice per 30min max — prevents push bombing when the bot
// flaps between offline/recovered across process restarts (in-memory only).
let lastKickPushTs = 0;
const KICK_PUSH_COOLDOWN_MS = 30 * 60 * 1000;
const HEALTH_RETRY_DELAY_MS = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function checkDeepHealthWithRetry() {
    try {
        const first = await wxBridge.deepHealth();
        if (first.ok || (first.stage !== 'unknown' && first.stage !== 'fatal')) {
            return first;
        }
        console.warn(`[HealthMonitor] Transient deepHealth (${first.stage}: ${first.reason}), retrying in ${HEALTH_RETRY_DELAY_MS / 1000}s...`);
    }
    catch (e) {
        console.warn(`[HealthMonitor] deepHealth failed (${e.message}), retrying in ${HEALTH_RETRY_DELAY_MS / 1000}s...`);
    }
    await sleep(HEALTH_RETRY_DELAY_MS);
    return wxBridge.deepHealth();
}
export const BotManager = {
    async init() {
        try {
            const status = await wxBridge.status();
            if (status.connected) {
                online = true;
                loginTime = new Date().toISOString();
                wasKickedNotified = false;
                console.log('[BotManager] wx4py bridge connected');
                return true;
            }
            console.warn('[BotManager] wx4py bridge running but WeChat not connected');
            return false;
        }
        catch (e) {
            console.warn('[BotManager] wx4py bridge not reachable:', e.message);
            return false;
        }
    },
    async restart() {
        online = false;
        loginTime = null;
        wasKickedNotified = false;
        return this.init();
    },
    getStatus() {
        return { online, loginTime };
    },
    startHealthMonitor() {
        // 5-minute interval — frequent enough to catch kicks, rare enough to avoid suspicion
        let checking = false;
        setInterval(async () => {
            if (checking)
                return;
            checking = true;
            try {
                const res = await checkDeepHealthWithRetry();
                const wasOnline = online;
                online = res.ok;
                if (!res.ok) {
                    // Log only on the transition, but alert whenever this offline session
                    // has not been announced yet — otherwise a restart while WeChat is
                    // already offline (online=false on boot) never fires a push.
                    if (wasOnline)
                        console.warn(`[HealthMonitor] WeChat offline: ${res.reason}`);
                    // Push once per offline session, and at most once per 30min overall
                    if (!wasKickedNotified) {
                        wasKickedNotified = true;
                        const now = Date.now();
                        if (now - lastKickPushTs >= KICK_PUSH_COOLDOWN_MS) {
                            lastKickPushTs = now;
                            pushNotify('微信掉线', `原因: ${res.reason}。二维码页面会自动刷新，扫码即恢复`, getQrViewUrl());
                        }
                    }
                }
                else if (!wasOnline) {
                    console.log('[HealthMonitor] WeChat recovered');
                    // No recovery push — the single offline notice is enough; the QR
                    // live page expires by itself once frames stop arriving.
                    wasKickedNotified = false;
                }
            }
            catch (e) {
                // Bridge unreachable even after retry — push once (respecting cooldown)
                console.warn(`[HealthMonitor] Bridge unreachable after retry: ${e.message}`);
                if (online && !wasKickedNotified) {
                    online = false;
                    wasKickedNotified = true;
                    const now = Date.now();
                    if (now - lastKickPushTs >= KICK_PUSH_COOLDOWN_MS) {
                        lastKickPushTs = now;
                        pushNotify('微信掉线', `wx4py bridge 无法连接 (${e.message})`);
                    }
                }
            }
            finally {
                checking = false;
            }
        }, 300000); // 5 min
        console.log('[HealthMonitor] Started (5min interval)');
    }
};
