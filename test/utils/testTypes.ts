import { DAO } from "typechain-types";

export type User = {
    balance: bigint
    accumulative: bigint
    limit: bigint
}

// const ParameterField = {
//   AccumulativeTransferFee: 0,
//   AccumulativePercent: 1,
//   AccumulativeUseFee: 2,
//   SponsorPercentFirst: 3,
//   SponsorPercent: 4,
//   TokenReservePercentFirst: 5,
//   TokenReservePercent: 6,
//   ToDevsPercentFirst: 7,
//   ToDevsPercent: 8,
//   MatchingPercent: 9,
//   Fee: 10,
//   GiftPrice: 11,
//   ClaimFrozenSponsorPercent: 12,
//   AccumulativeDecayTime: 13,
//   DecayTimeNFTM: 14,
//   TotalDistributePercent: 15,
//   MatchingThreshold: 16,
//   AccumulativeClaimDistributeSponsor: 17,
//   AccumulativeClaimDistributeCompany: 18,
//   AccumulativeClaimDistributeTokenReserve: 19,
//   Distribution: 20,
//   AutoSellPeriods: 21
// } as const;

// export type ParameterFieldType = typeof ParameterField[keyof typeof ParameterField];

// const NftField = {
//   Price: 0,
//   Limit: 1,
//   AutoBuys: 2,
//   StakeTime: 3,
//   MiningTime: 4,
//   EarnLevels: 5
// } as const;

// export type NftFieldType = typeof NftField[keyof typeof NftField];

// const UpdateBalanceActionEnum = {
//   DISTRIBUTION: 0,
//   MATCHING: 1,
//   SPONSOR: 2,
//   PURCHASE: 3,
//   TRANSFER: 4,
//   UNFREEZE: 5,
//   GIFT: 6,
//   WITHDRAW: 7
// }

// export type UpdateBalanceAction = typeof UpdateBalanceActionEnum[keyof typeof UpdateBalanceActionEnum]

export type ProposeArgs = Parameters<DAO['propose']>;
export type ProposeArgsHashed = Parameters<DAO['getProposalId']>;
export type ParameterUpdate = { field: number, index: bigint, value: bigint }


export enum ParameterField {
  AccumulativeTransferFee,
  AccumulativePercent,
  AccumulativeUseFee,
  SponsorPercentFirst,
  SponsorPercent,
  TokenReservePercentFirst,
  TokenReservePercent,
  ToDevsPercentFirst,
  ToDevsPercent,
  Fee,
  LoanFee,
  WithdrawalFee,
  GiftPrice,
  ClaimFrozenSponsorPercent,
  BusinessSalePrice,
  AccumulativeDecayTime,
  DecayTimeNFTM,
  TotalDistributePercent,
  GiftHoldLimit,
  BusinessSale,
  MatchingThreshold,
  AccumulativeClaimDistributeSponsor,
  AccumulativeClaimDistributeCompany,
  AccumulativeClaimDistributeTokenReserve,
  AccumulativeClaimDistributeGiftSponsor,
  AccumulativeClaimDistributeGiftCompany,
  AccumulativeClaimDistributeGiftTokenReserve,
  Distribution,
  AutoSellPeriods,
  RebuyThreshold,
  SaleLimitPercent,
  LoanLtv,
  AutoSellPercents,
  ClaimDeadline,
  ManualMinLevel,
  AutoMinLevel,
  MatchingPercent,
  BuyFee,
  SellFee,
  AutoSellFee,
  RequestFeePercent,
  RequestFeeMin,
  // NFT term, seconds
  RegularTerm,
  GiftTerm,
  // a deposit into FinPro from the balance, per mille, to the dev balance
  FinProDepositFee
}

/// IDepositTRv2.Source: where the money of a deposit to the DA node comes from
export enum NodeSource {
  TRANCHE,
  REQUEST_PAYMENT,
  LOAN_FEE,
  SALE_OVER_LIMIT,
  UNCLAIMED,
  HOLDER
}

export enum NftField {
  Price,
  Limit,
  AutoBuys,
  FarmingTime,
  MiningTime,
  EarnLevels
}

// Events with an action, as LibTypes declares them

export enum AddressKind {
  AML_CHECKER,
  FINPRO_LEDGER,
  FINPRO_PRODUCT,
  HOLDER,
  TOKEN_RESERVE
}

export enum UserFlag {
  AUTO_BUY,
  AUTO_RENEW,
  FINPRO_CONSENT
}

export enum PaymentKind {
  CHECKS,
  FINPRO_DEPOSIT,
  DAO_REQUEST
}

export enum RaffleRandomnessAction {
  REQUESTED,
  FULFILLED
}

export enum RaffleWinnerAction {
  SELECTED,
  EXPIRED,
  CONDITIONS
}

export enum RafflePrizeAction {
  LOCKED,
  RETURNED,
  BURNED
}

export enum RaffleEndReason {
  NO_PARTICIPANTS,
  COMMIT_TIMEOUT,
  VRF_TIMEOUT,
  CLOSED
}

export enum VoucherAction {
  PURCHASE,
  UPGRADE,
  GIFT_UPGRADE,
  REBUY,
  EXPIRED
}
