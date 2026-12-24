/**
 * Host network-change watcher (#5221 workaround, opt-in): a long-lived proxy
 * process can keep a stale system-resolver state after a VPN / WSL / adapter
 * switch, so tunnel admission and egress getaddrinfo fail until the process
 * is re-executed. This watcher samples the host network state and, once a
 * changed state has been stable for a settle window, asks the caller to hand
 * the port to a fresh process.
 *
 * The default is OFF at the CLI layer (network.restartOnNetworkChange /
 * BILI_NETWORK_CHANGE_RESTART): #5323's owner decision was diagnostic-only
 * for the resolver wedge, and an automatic re-exec is a deliberate deviation
 * for deployments that accept a short reconnect window on network switches.
 */
import os from "node:os";
import dns from "node:dns";
import type { Logger } from "./logger.js";

/** Default sampling cadence. */
export const NETWORK_WATCH_POLL_MS = 5_000;
/** How long a changed state must stay stable before we act on it. */
export const NETWORK_WATCH_SETTLE_MS = 5_000;
/** Backoff after a failed handover (e.g. in-flight requests kept draining). */
export const NETWORK_WATCH_RETRY_MS = 60_000;

export type NetworkChangeWatcherOptions = {
    /** Sampling cadence in ms (tests use a short value). */
    pollMs?: number;
    /** A changed signature must remain stable this long before onChange runs. */
    settleMs?: number;
    /** Wait this long before retrying after onChange reported failure. */
    retryMs?: number;
    /** Signature reader seam (defaults to networkSignature; injectable for tests). */
    readSignature?: () => string;
    /** Called once per settled change. Return true when the handover was
     *  accepted (the process is expected to exit), false to retry later. */
    onChange: (previous: string, current: string) => boolean | Promise<boolean>;
    log?: Logger;
};

export type NetworkChangeWatcher = { stop: () => void };

/** Deterministic snapshot of non-internal interfaces plus the resolver list.
 *  Includes name/family/address/netmask/mac/cidr so a DHCP renew, VPN tunnel
 *  up/down, or DNS server switch all produce a different signature. */
export function networkSignature(): string {
    const parts: string[] = [];
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces).sort()) {
        for (const addr of interfaces[name] ?? []) {
            if (addr.internal) continue;
            parts.push([
                name,
                String(addr.family),
                addr.address,
                addr.netmask ?? "",
                addr.mac ?? "",
                addr.cidr ?? "",
            ].join("|"));
        }
    }
    parts.sort();
    const servers = dns.getServers().slice().sort();
    return `if=${parts.join(";")};dns=${servers.join(",")}`;
}

/** Start polling the host network state. The returned handle's stop() clears
 *  the pending timer; the timer is unref'd so it never keeps a process alive. */
export function startNetworkChangeWatcher(opts: NetworkChangeWatcherOptions): NetworkChangeWatcher {
    const pollMs = Math.max(1, opts.pollMs ?? NETWORK_WATCH_POLL_MS);
    const settleMs = Math.max(0, opts.settleMs ?? NETWORK_WATCH_SETTLE_MS);
    const retryMs = Math.max(0, opts.retryMs ?? NETWORK_WATCH_RETRY_MS);
    const read = opts.readSignature ?? networkSignature;
    const log = opts.log;

    const safeRead = (): string | undefined => {
        try {
            return read();
        } catch (err) {
            log?.("warn", `[net-watch] could not sample network state: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
    };

    let baseline = safeRead();
    let pending: string | undefined;
    let pendingSince = 0;
    let retryAt = 0;
    let stopped = false;
    let checking = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (): void => {
        if (stopped) return;
        timer = setTimeout(() => { timer = undefined; void tick(); }, pollMs);
        timer.unref?.();
    };

    const tick = async (): Promise<void> => {
        if (stopped || checking) return schedule();
        if (baseline === undefined) {
            baseline = safeRead();
            return schedule();
        }
        const sig = safeRead();
        if (sig === undefined) return schedule();
        if (sig === baseline) {
            if (pending !== undefined) {
                log?.("info", "[net-watch] network state returned to its baseline before the change settled; restart cancelled");
            }
            pending = undefined;
            return schedule();
        }
        const now = Date.now();
        if (pending !== sig) {
            pending = sig;
            pendingSince = now;
            log?.("info", "[net-watch] network change detected; waiting for the new state to settle before restarting");
            return schedule();
        }
        if (now - pendingSince < settleMs || now < retryAt) return schedule();

        checking = true;
        let ok = false;
        try {
            ok = await opts.onChange(baseline, sig);
        } catch (err) {
            log?.("warn", `[net-watch] restart trigger failed: ${err instanceof Error ? err.message : String(err)}`);
            ok = false;
        } finally {
            checking = false;
        }
        if (stopped) return;
        if (ok) {
            baseline = sig;
            pending = undefined;
            retryAt = 0;
            log?.("info", "[net-watch] restart accepted; waiting for the replacement process");
        } else {
            retryAt = Date.now() + retryMs;
            log?.("warn", `[net-watch] restart did not take over; retrying in ${Math.round(retryMs / 1000)}s`);
        }
        schedule();
    };

    log?.("info", `[net-watch] watching network state (poll ${pollMs}ms, settle ${settleMs}ms)`);
    schedule();
    return {
        stop() {
            stopped = true;
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
        },
    };
}
