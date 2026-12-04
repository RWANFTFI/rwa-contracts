// events.ts
import { Marketing__factory, ResolverNFT__factory } from "../../typechain-types";
import type { TransactionReceipt } from "ethers";

// -----------------------------------------
// BalanceUpdated
// -----------------------------------------
export function parseBalanceUpdatedEventsByUser(
    receipt: TransactionReceipt
): Map<
    string,
    Array<{
        accumulativeBalance: bigint;
        balance: bigint;
        isAdd: boolean;
        action: number;
    }>
> {
    const eventsMap = new Map();
    const iface = Marketing__factory.createInterface();

    for (const log of receipt.logs) {
        try {
            const parsed = iface.parseLog(log);
            if (!parsed) continue
            if (parsed.name === "BalanceUpdated") {
                const user = parsed.args.user;
                const data = {
                    accumulativeBalance: parsed.args.accumulativeBalance,
                    balance: parsed.args.balance,
                    isAdd: parsed.args.isAdd,
                    action: parsed.args.action
                };
                if (!eventsMap.has(user)) eventsMap.set(user, []);
                eventsMap.get(user)!.push(data);
            }
        } catch {}
    }

    return eventsMap;
}

// -----------------------------------------
// LostProfit
// -----------------------------------------
export function parseLostProfitEventsByUser(
    receipt: TransactionReceipt
): Map<string, Array<{ amount: bigint }>> {
    const eventsMap = new Map();
    const iface = Marketing__factory.createInterface();

    for (const log of receipt.logs) {
        try {
            const parsed = iface.parseLog(log);
            if (!parsed) continue
            if (parsed.name === "LostProfit") {
                const user = parsed.args.user;
                const data = { amount: parsed.args.amount };
                if (!eventsMap.has(user)) eventsMap.set(user, []);
                eventsMap.get(user)!.push(data);
            }
        } catch {}
    }

    return eventsMap;
}

// -----------------------------------------
// Frozen
// -----------------------------------------
export function parseFrozenEventsByUser(
    receipt: TransactionReceipt
): Map<string, Array<{ amount: bigint; deadline: bigint; index: bigint }>> {
    const eventsMap = new Map();
    const iface = Marketing__factory.createInterface();

    for (const log of receipt.logs) {
        try {
            const parsed = iface.parseLog(log);
            if (!parsed) continue
            if (parsed.name === "Frozen") {
                const user = parsed.args.user;
                const data = {
                    amount: parsed.args.amount,
                    deadline: parsed.args.deadline,
                    index: parsed.args.index
                };
                if (!eventsMap.has(user)) eventsMap.set(user, []);
                eventsMap.get(user)!.push(data);
            }
        } catch {}
    }

    return eventsMap;
}

// -----------------------------------------
// Unfrozen
// -----------------------------------------
export function parseUnfrozenEventsByUser(
    receipt: TransactionReceipt
): Map<string, Array<{ amount: bigint; index: bigint; resolved: boolean }>> {
    const eventsMap = new Map();
    const iface = Marketing__factory.createInterface();

    for (const log of receipt.logs) {
        try {
            const parsed = iface.parseLog(log);
            if (!parsed) continue
            if (parsed.name === "Unfrozen") {
                const user = parsed.args.user;
                const data = {
                    amount: parsed.args.amount,
                    index: parsed.args.index,
                    resolved: parsed.args.resolved
                };
                if (!eventsMap.has(user)) eventsMap.set(user, []);
                eventsMap.get(user)!.push(data);
            }
        } catch {}
    }

    return eventsMap;
}

// -----------------------------------------
// FreezeClaimed
// -----------------------------------------
export function parseFreezeClaimedEventsByUser(
    receipt: TransactionReceipt
): Map<string, Array<{ amount: bigint; index: bigint }>> {
    const eventsMap = new Map();
    const iface = Marketing__factory.createInterface();

    for (const log of receipt.logs) {
        try {
            const parsed = iface.parseLog(log);
            if (!parsed) continue
            if (parsed.name === "FreezeClaimed") {
                const user = parsed.args.user;
                const data = { amount: parsed.args.amount, index: parsed.args.index };
                if (!eventsMap.has(user)) eventsMap.set(user, []);
                eventsMap.get(user)!.push(data);
            }
        } catch {}
    }

    return eventsMap;
}

// -----------------------------------------
// giftGranted
// -----------------------------------------
export function parseGiftGrantedEventsByUser(
    receipt: TransactionReceipt
): Map<string, Array<{ tokenId: bigint; level: bigint }>> {
    const eventsMap = new Map();
    const iface = ResolverNFT__factory.createInterface();

    for (const log of receipt.logs) {
        try {
            const parsed = iface.parseLog(log);
            if (!parsed) continue
            if (parsed.name === "GiftGranted") {
                const user = parsed.args.user;
                const data = { tokenId: parsed.args.tokenId, level: parsed.args.level };
                if (!eventsMap.has(user)) eventsMap.set(user, []);
                eventsMap.get(user)!.push(data);
            }
        } catch {}
    }

    return eventsMap;
}