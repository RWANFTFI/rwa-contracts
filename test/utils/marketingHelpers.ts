import { expect } from "chai";
import { ethers } from "hardhat";

// A model of the diamond marketing (contracts/diamond/libraries/LibMarketingLogic.sol), line by line: the purchase
// (_processPurchase), the Sponsor Bonus with its freeze, Matching, the tree distribution, the accrual with its fee and
// accumulative share (distributeToUser), AutoBuy inside an accrual, the release of the freezes (_unfreeze) and their
// claim after 72 hours (_claimFreeze). Regular NFTs only, all of them active, nobody banned, no personal depth: the
// tests that use it check those preconditions themselves. The tree placement is read from the chain, the money is not.

export const DENOMINATOR = 1000n;
export const FREEZE_TIME = 72n * 60n * 60n;
export const UNFREEZE_LIMIT = 5; // LibConstants

export type Freeze = { buyer: string; amount: bigint; deadline: bigint; autoBuy: boolean };
export type ModelUser = {
  address: string;
  balance: bigint;
  accumulative: bigint;
  limit: bigint;
  earnedByRef: bigint;
  autoBuys: bigint;
  autoBuyEnabled: boolean;
  level: number; // of the regular NFT, 0 for the root's fake one and before a purchase
  freezes: Freeze[]; // index 0 is the empty one pushed at the registration
  lastResolved: number;
  sponsor: string; // "" for the root
  up: string; // the tree parent, "" for the root
  registered: boolean;
};
export type Nft = { price: bigint; limit: bigint; autoBuys: bigint; earnLevels: bigint };

export class MarketingModel {
  users = new Map<string, ModelUser>();
  dev = 0n;
  tokenReserve = 0n;
  now = 0n; // the timestamp of the block being modelled: the freeze deadlines
  p: any;
  nfts: Nft[] = [];

  /// the parameters, the levels and the root as the fixture leaves them
  static async create(f: any) {
    const m = new MarketingModel();
    const params = await f.parameters.getParameters();
    m.p = {
      sponsorPercentFirst: params.sponsorPercentFirst,
      sponsorPercent: params.sponsorPercent,
      toDevsPercentFirst: params.toDevsPercentFirst,
      toDevsPercent: params.toDevsPercent,
      tokenReservePercentFirst: params.tokenReservePercentFirst,
      tokenReservePercent: params.tokenReservePercent,
      matchingPercent: params.matchingPercent,
      fee: params.fee,
      accumulativePercent: params.accumulativePercent,
      accumulativeUseFee: params.accumulativeUseFee,
      claimFrozenSponsorPercent: params.claimFrozenSponsorPercent,
      totalDistributePercent: BigInt(params.totalDistributePercent),
      matchingThresholds: [...params.matchingThresholds].map((x: any) => BigInt(x)),
      distribution: [...params.distribution].map((x: any) => BigInt(x)),
    };
    for (let level = 0; level <= 10; level++) {
      const nft = await f.parameters.getRegular(level);
      m.nfts.push({ price: nft.price, limit: nft.limit, autoBuys: BigInt(nft.autoBuys), earnLevels: BigInt(nft.earnLevels) });
    }
    m.dev = await f.view.getDevBalance();
    m.tokenReserve = await f.view.getTokenReserveBalance();
    const root = await m.load(f, f.deployer.address);
    root.level = 0;
    return m;
  }

  /// a user as the chain has it now (the root, or one the test set up with the testing facet)
  async load(f: any, address: string) {
    const u = await f.view.getUser(address);
    const t = await f.view.getTreeUser(address);
    const info = await f.resolver.getUserTokenInfo(await f.view.getUserIdByAddress(address));
    const addressOf = async (id: bigint) => (id === 0n ? "" : await f.view.getUserAddressById(id));
    const user: ModelUser = {
      address,
      balance: u.balance,
      accumulative: u.accumulativeBalance,
      limit: u.limit,
      earnedByRef: u.earnedByRef,
      autoBuys: u.autoBuys,
      autoBuyEnabled: u.autoBuyEnabled,
      level: Number(info.level),
      freezes: [{ buyer: "", amount: 0n, deadline: 0n, autoBuy: false }],
      lastResolved: Number(await f.view.getLastResolverFreeze(address)),
      sponsor: await addressOf(t.sponsor),
      up: await addressOf(t.up),
      registered: t.active,
    };
    this.users.set(address, user);
    return user;
  }

  user(address: string): ModelUser {
    let u = this.users.get(address);
    if (!u) {
      u = {
        address,
        balance: 0n,
        accumulative: 0n,
        limit: 0n,
        earnedByRef: 0n,
        autoBuys: 0n,
        autoBuyEnabled: false,
        level: 0,
        freezes: [],
        lastResolved: 0,
        sponsor: "",
        up: "",
        registered: false,
      };
      this.users.set(address, u);
    }
    return u;
  }

  deposit(address: string, amount: bigint) {
    this.user(address).balance += amount;
  }

  /// the purchase of a new user: placed by the purchase, the placement read from the chain after it
  async buyNFT(f: any, address: string, level: number) {
    const u = this.user(address);
    const t = await f.view.getTreeUser(address);
    u.sponsor = await f.view.getUserAddressById(t.sponsor);
    u.up = await f.view.getUserAddressById(t.up);
    const exists = u.registered;
    if (!exists) {
      u.registered = true;
      u.freezes.push({ buyer: "", amount: 0n, deadline: 0n, autoBuy: false });
    }
    const nft = this.nfts[level];
    expect(this.pay(u, nft.price), "the buyer pays").eq(true);
    u.autoBuys = nft.autoBuys;
    u.level = level;
    this.processPurchase(u, nft.price, nft.limit, exists, false);
  }

  /// a manual rebuy or upgrade (to a level of an active NFT)
  rebuyOrUpgrade(address: string, level: number) {
    const u = this.user(address);
    const nft = this.nfts[level];
    expect(this.pay(u, nft.price), "the buyer pays").eq(true);
    if (level !== u.level) u.autoBuys = nft.autoBuys; // an upgrade gives the attempts of the new level, a rebuy keeps them
    u.level = level;
    this.processPurchase(u, nft.price, nft.limit, true, false);
  }

  /// LibPaymentLogic.paymentCapability and the payment of paymentForToken without vouchers
  pay(u: ModelUser, price: bigint) {
    const useFee = this.p.accumulativeUseFee;
    const maxCover = (u.accumulative * (DENOMINATOR - useFee)) / DENOMINATOR;
    let fromAccumulative: bigint;
    let fromBalance: bigint;
    if (price <= maxCover) {
      fromAccumulative = (price * DENOMINATOR) / (DENOMINATOR - useFee);
      fromBalance = 0n;
    } else {
      fromAccumulative = u.accumulative;
      fromBalance = price - (fromAccumulative * (DENOMINATOR - useFee)) / DENOMINATOR;
      if (u.balance < fromBalance) return false;
    }
    u.accumulative -= fromAccumulative;
    u.balance -= fromBalance;
    this.tokenReserve += (fromAccumulative * useFee) / DENOMINATOR;
    return true;
  }

  processPurchase(buyer: ModelUser, price: bigint, limit: bigint, exists: boolean, autoBuy: boolean) {
    const p = this.p;
    const sponsor = buyer.sponsor === "" ? undefined : this.user(buyer.sponsor);
    const toSponsor = (price * (exists ? p.sponsorPercent : p.sponsorPercentFirst)) / DENOMINATOR;
    const toDevs = (price * (exists ? p.toDevsPercent : p.toDevsPercentFirst)) / DENOMINATOR;
    let toTokenReserve = (price * (exists ? p.tokenReservePercent : p.tokenReservePercentFirst)) / DENOMINATOR;

    const s = this.sponsorDistribute(sponsor, buyer, toSponsor, !exists, autoBuy);
    const matching = this.matchingDistribute(sponsor, buyer, toSponsor, autoBuy);
    const tree = this.distributeTree(buyer, price, autoBuy);
    toTokenReserve += s.fee + tree.fee + matching.fee;
    const remainder =
      price - (toDevs + toTokenReserve + s.distributed + tree.distributed + matching.distributed + s.toFreeze + tree.undistributed + matching.toDevs);
    this.dev += remainder;
    if (sponsor) sponsor.earnedByRef += price;
    buyer.limit = limit;
    if (buyer.freezes.length > buyer.lastResolved + 1) this.unfreeze(buyer);
    this.dev += toDevs;
    this.tokenReserve += toTokenReserve;
  }

  sponsorDistribute(sponsor: ModelUser | undefined, buyer: ModelUser, amount: bigint, isFirst: boolean, autoBuy: boolean) {
    const [distributed, fee] = this.distributeToUser(sponsor, amount, autoBuy);
    const undistributed = amount - distributed - fee;
    let toFreeze = 0n;
    if (undistributed > 0n && (isFirst || autoBuy)) {
      toFreeze = undistributed;
      sponsor!.freezes.push({ buyer: buyer.address, amount: toFreeze, deadline: this.now + FREEZE_TIME, autoBuy });
    }
    return { distributed, fee, toFreeze };
  }

  matchingDistribute(sponsor: ModelUser | undefined, buyer: ModelUser, amount: bigint, autoBuy: boolean) {
    let distributed = 0n;
    let fee = 0n;
    let toDevs = 0n;
    let upper = sponsor;
    for (let level = 0; level < 3; level++) {
      upper = upper && upper.sponsor !== "" ? this.user(upper.sponsor) : undefined;
      if (!upper) break;
      const matching = (amount * this.p.matchingPercent) / DENOMINATOR;
      if (upper.earnedByRef < this.p.matchingThresholds[level] || upper.level < 4) toDevs += matching;
      else {
        const [d, f] = this.distributeToUser(upper, matching, autoBuy);
        distributed += d;
        fee += f;
      }
    }
    this.dev += toDevs;
    return { distributed, fee, toDevs };
  }

  distributeTree(buyer: ModelUser, amount: bigint, autoBuy: boolean) {
    let distributed = 0n;
    let fee = 0n;
    let level = 1;
    let upper = buyer.up === "" ? undefined : this.user(buyer.up);
    while (upper && level < 23) {
      const toDistribute = (amount * this.p.distribution[level - 1]) / DENOMINATOR;
      if (toDistribute === 0n) {
        upper = upper.up === "" ? undefined : this.user(upper.up);
        level++;
        continue;
      }
      const earns = this.nfts[upper.level].earnLevels >= BigInt(level);
      if (upper.limit === 0n) {
        const bought = earns ? this.tryAutoBuy(upper, autoBuy)[0] : false;
        if (!bought) {
          // the level goes to the next one up
          upper = upper.up === "" ? undefined : this.user(upper.up);
          continue;
        }
      }
      if (earns) {
        const [d, f] = this.distributeToUser(upper, toDistribute, autoBuy);
        distributed += d;
        fee += f;
      }
      upper = upper.up === "" ? undefined : this.user(upper.up);
      level++;
    }
    const undistributed = (amount * this.p.totalDistributePercent) / DENOMINATOR - distributed - fee;
    this.dev += undistributed;
    return { distributed, fee, undistributed };
  }

  /// the accrual: the limit (AutoBuys while it is short), the fee to Token Reserve by the caller, the accumulative share
  distributeToUser(u: ModelUser | undefined, amount: bigint, autoBuy: boolean): [bigint, bigint] {
    if (!u) return [0n, 0n];
    let limit = u.limit;
    while (limit < amount) {
      if (u.autoBuys === 0n) break;
      const [bought, left] = this.tryAutoBuy(u, autoBuy);
      if (!bought) break;
      limit += left;
    }
    let toDistribute = limit > amount ? amount : limit;
    const fee = (toDistribute * this.p.fee) / DENOMINATOR;
    toDistribute -= fee;
    const accumulative = (toDistribute * this.p.accumulativePercent) / DENOMINATOR;
    u.accumulative += accumulative;
    u.balance += toDistribute - accumulative;
    u.limit = limit - toDistribute - fee;
    return [toDistribute, fee];
  }

  tryAutoBuy(u: ModelUser, autoBuy: boolean): [boolean, bigint] {
    if (autoBuy || u.autoBuys === 0n || !u.autoBuyEnabled) return [false, 0n];
    const nft = this.nfts[u.level];
    if (!this.pay(u, nft.price)) return [false, 0n];
    u.autoBuys--;
    this.processPurchase(u, nft.price, nft.limit, true, true);
    return [true, u.limit];
  }

  unfreeze(u: ModelUser) {
    const limit = u.limit;
    let unfreezed = 0n;
    let finished = true;
    let counter = 0;
    for (let i = u.lastResolved + 1; i < u.freezes.length; i++) {
      if (counter === UNFREEZE_LIMIT) {
        u.lastResolved = i - 1;
        finished = false;
        break;
      }
      const freeze = u.freezes[i];
      if (unfreezed + freeze.amount > limit) {
        u.lastResolved = i - 1;
        finished = false;
        if (limit > unfreezed) {
          freeze.amount -= limit - unfreezed;
          unfreezed = limit;
        }
        break;
      }
      unfreezed += freeze.amount;
      freeze.amount = 0n;
      counter++;
    }
    if (finished) u.lastResolved = u.freezes.length - 1;
    u.limit -= unfreezed;
    const fee = (unfreezed * this.p.fee) / DENOMINATOR;
    const toDistribute = unfreezed - fee;
    const accumulative = (toDistribute * this.p.accumulativePercent) / DENOMINATOR;
    this.tokenReserve += fee;
    u.accumulative += accumulative;
    u.balance += toDistribute - accumulative;
    return unfreezed;
  }

  /// ServiceFacet.claimFreezes for one user: up to `count` freezes past their deadline, from the oldest one
  claimFreezes(address: string, count: number) {
    const u = this.user(address);
    let last = u.lastResolved + 1;
    let counter = 0;
    while (last < u.freezes.length && counter < count && u.freezes[last].deadline <= this.now) {
      this.claimFreeze(u, last);
      last++;
      counter++;
    }
    u.lastResolved = last - 1;
  }

  /// _claimFreeze: ClaimFrozenSponsorPercent of the freeze to the owner's sponsor, what his limit does not take to the
  /// sponsor's sponsor, the rest of that, the fees and all the other part to Token Reserve
  claimFreeze(u: ModelUser, index: number) {
    const amount = u.freezes[index].amount;
    const sponsor = u.sponsor === "" ? undefined : this.user(u.sponsor);
    const toSponsor = (amount * this.p.claimFrozenSponsorPercent) / DENOMINATOR;
    let [distributed, fee] = this.distributeToUser(sponsor, toSponsor, false);
    let remainder = toSponsor - distributed - fee;
    if (remainder > 0n && sponsor && sponsor.sponsor !== "") {
      const [d, f] = this.distributeToUser(this.user(sponsor.sponsor), remainder, false);
      remainder -= d + f;
      fee += f;
    }
    this.tokenReserve += amount - toSponsor + remainder + fee;
  }

  pendingFreezes() {
    let total = 0n;
    for (const u of this.users.values()) for (let i = u.lastResolved + 1; i < u.freezes.length; i++) total += u.freezes[i].amount;
    return total;
  }

  totalHeld() {
    let total = this.dev + this.tokenReserve + this.pendingFreezes();
    for (const u of this.users.values()) total += u.balance + u.accumulative;
    return total;
  }

  /// every modelled user, the dev balance and Token Reserve equal to the chain
  async check(f: any, label = "") {
    expect(await f.view.getDevBalance(), `${label} dev balance`).eq(this.dev);
    expect(await f.view.getTokenReserveBalance(), `${label} Token Reserve`).eq(this.tokenReserve);
    for (const u of this.users.values()) {
      const c = await f.view.getUser(u.address);
      const name = `${label} ${u.address.slice(0, 8)}`;
      expect(c.balance, `${name} balance`).eq(u.balance);
      expect(c.accumulativeBalance, `${name} accumulative`).eq(u.accumulative);
      expect(c.limit, `${name} limit`).eq(u.limit);
      expect(c.earnedByRef, `${name} earnedByRef`).eq(u.earnedByRef);
      expect(c.autoBuys, `${name} autoBuys`).eq(u.autoBuys);
      if (!u.registered) continue;
      expect(Number(await f.view.getLastResolverFreeze(u.address)), `${name} last resolved freeze`).eq(u.lastResolved);
      for (let i = u.lastResolved + 1; i < u.freezes.length; i++) {
        const freeze = await f.view.getFreeze(u.address, i);
        expect(freeze.amount, `${name} freeze ${i}`).eq(u.freezes[i].amount);
        expect(freeze.deadline, `${name} freeze ${i} deadline`).eq(u.freezes[i].deadline);
      }
      await expect(f.view.getFreeze(u.address, u.freezes.length), `${name} no more freezes`).reverted;
    }
  }
}

/// the timestamp of the block of a transaction: the model's "now" for it
export async function blockTime(tx: any) {
  const receipt = await tx.wait();
  return BigInt((await ethers.provider.getBlock(receipt.blockNumber))!.timestamp);
}
