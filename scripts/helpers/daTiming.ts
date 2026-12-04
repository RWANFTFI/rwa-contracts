// The timing profiles of DA v2: LibDaStorage.Timing of TokenReserveV2, written once at its
// initialization. The reference model (scripts/sim/dav2/model.ts), the deploy script and the tests take them from here.

export interface DaTiming {
  day: number; // seconds in a DA day, a multiple of 144 slots
  window: number; // days of the opening window; its last day opens the rest of the limit
  stages: [number, number, number, number]; // auto sale stages, days from day 0 of the batch
  loanInterval: number; // seconds between the new loans of a user
  loanCutoff: number; // days before the next stage of the batch with no new loan
}

/// the production profile, the only one TokenReserveV2 takes on BSC mainnet
export const MAINNET_TIMING: DaTiming = {
  day: 86_400,
  window: 90,
  stages: [210, 300, 390, 455],
  loanInterval: 7 * 86_400,
  loanCutoff: 30,
};

/// The testnet demo: a DA day of 144 seconds, the shortest the contract takes (a slot of a second); the
/// limit opens by a tenth a day, whole on day 9 (21.6 min); stage 1 on day 21, 28.8 min after the whole limit; the
/// stage gaps of the mainnet profile 90, 90 and 65 days taken 3.6 times shorter: 25, 25 and 18 days (an hour, an hour,
/// 43.2 min); the loans the same: 2 days apart, none 8 days before a stage. The whole cycle in 3 h 34 min.
/// The claim deadline of the DAO scales by the first gap (LibDaBatch.open): 120 days of the mainnet profile are stage 1.
export const DEMO_TIMING: DaTiming = {
  day: 144,
  window: 10,
  stages: [21, 46, 71, 89],
  loanInterval: 288,
  loanCutoff: 8,
};

/// the earlier demo: a DA day of an hour, the window of 12, stages 14/30/33/36
export const DEMO_HOUR_TIMING: DaTiming = {
  day: 3_600,
  window: 12,
  stages: [14, 30, 33, 36],
  loanInterval: 3_600,
  loanCutoff: 2,
};

export const DA_TIMINGS: Record<string, DaTiming> = { mainnet: MAINNET_TIMING, demo: DEMO_TIMING, "demo-hour": DEMO_HOUR_TIMING };

/// the struct of the contract (LibDaStorage.Timing)
export function contractTiming(t: DaTiming) {
  return {
    day: t.day,
    window: t.window,
    stage1: t.stages[0],
    stage2: t.stages[1],
    stage3: t.stages[2],
    stage4: t.stages[3],
    loanInterval: t.loanInterval,
    loanCutoff: t.loanCutoff,
  };
}

/// NFT term: the term of a regular NFT and a gift with their DAO ranges, seconds; written
/// once by UpgradeInit_Membership. The legacy dates (NFTs bought before the update) are the mainnet ones everywhere.
export interface MembershipTerms {
  regularTerm: number;
  giftTerm: number;
  regularMin: number;
  regularMax: number;
  giftMin: number;
  giftMax: number;
}

const DAY = 86_400;
const HOUR = 3_600;

/// mainnet: 3 years and 1 year, DAO 1-5 years; the only terms BSC mainnet takes (LibMembershipLogic.init)
export const MAINNET_TERMS: MembershipTerms = {
  regularTerm: 1095 * DAY,
  giftTerm: 365 * DAY,
  regularMin: 365 * DAY,
  regularMax: 1825 * DAY,
  giftMin: 365 * DAY,
  giftMax: 1825 * DAY,
};

/// the demo: a regular NFT outlives the whole DA cycle of DEMO_TIMING (3 h 34 min) even at its lower
/// bound — a "demo year" of 4 hours: 12 h, DAO 4-20 h; a gift buys no DA — a "demo year" of an hour: 1 h, DAO 1-5 h
export const DEMO_TERMS: MembershipTerms = {
  regularTerm: 12 * HOUR,
  giftTerm: 1 * HOUR,
  regularMin: 4 * HOUR,
  regularMax: 20 * HOUR,
  giftMin: 1 * HOUR,
  giftMax: 5 * HOUR,
};

export const MEMBERSHIP_TERMS: Record<string, MembershipTerms> = { mainnet: MAINNET_TERMS, demo: DEMO_TERMS };

/// the arguments of UpgradeInit_Membership.init
export function membershipInitArgs(t: MembershipTerms) {
  return [t.regularTerm, t.giftTerm, t.regularMin, t.regularMax, t.giftMin, t.giftMax];
}
