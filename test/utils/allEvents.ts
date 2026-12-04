// allEvents.ts
// import {
//   ResolverNFT__factory,
//   Marketing__factory,
//   MyTree__factory,
//   DAO__factory,
//   Parameters__factory
// } from "../../typechain-types";
import type { TransactionReceipt } from "ethers";
import { Interface } from "ethers";
import { LibTypes } from '../../typechain-types/contracts/diamond/upgradeInitializers/DiamondInit';

// -----------------------------------------
// Event argument types
// -----------------------------------------

// ResolverNFT
type GiftGrantedArgs = { user: string; tokenId: bigint; level: bigint };
type GiftActivatedArgs = { user: string; tokenId: bigint };

// Marketing
type BalanceUpdatedArgs = {
  user: string;
  accumulativeBalance: bigint;
  balance: bigint;
  level: number;
  isAdd: boolean;
  action: number;
};
type TokenReserveReplenishmentArgs = { amount: bigint };
type DevBalanceReplenishmentArgs = { amount: bigint; source: number };
type TokenBoughtArgs = { user: string; tokenId: bigint; level: bigint; autoBuy: boolean };
type GiftUpgradedArgs = { user: string; tokenIdOld: bigint; tokenIdNew: bigint; level: bigint };
type FrozenArgs = { user: string; amount: bigint; deadline: bigint; index: bigint };
type UnfrozenArgs = { user: string; amount: bigint; index: bigint; resolved: boolean };
type FreezeClaimedArgs = { user: string; amount: bigint; index: bigint };
type DepositArgs = { user: string; amount: bigint; chainId: bigint };
type WithdrawArgs = { user: string; amount: bigint };
type LostProfitArgs = { user: string; amount: bigint };
type AutoBuyStatusArgs = { user: string; status: boolean };
type BusinessSoldArgs = { oldOwner: string; newOwner: string };

// MyTree
type UserPlacedArgs = { user: string; sponsor: string; up: string; isLeft: boolean };

// ERC721
type TransferArgs = { from: string; to: string; tokenId: bigint };
type ApprovalArgs = { owner: string; approved: string; tokenId: bigint };
type ApprovalForAllArgs = { owner: string; operator: string; approved: boolean };

// DAO
type ProposalCreatedArgs = {
  proposalId: bigint;
  proposer: string;
  targets: string[];
  values: bigint[];
  signatures: string[];
  calldatas: string[];
  voteStart: bigint;
  voteEnd: bigint;
  description: string;
};

// Parameters
type InitialParametersArgs = {
  params: LibTypes.ParametersStruct
}
type ParametersRangesArgs = { ranges: LibTypes.ParameterRangeStruct[] }
// type ParametersUpdatedArgs = { updates: ParameterUpdateStruct[] }
type NewNFTArgs = { index: bigint; nft: LibTypes.NFTStruct; ranges: LibTypes.RangesNFTStruct }
// type NftUpdatedArgs = { level: bigint; updates: LibTypes.NFTUpdateStruct[] }
type NftDisabledStatusArgs = { level: bigint; isDisabled: boolean }
type NewGiftNFTArgs = {
  index: bigint;
  nft: LibTypes.GiftNFTStruct;
  ranges: LibTypes.RangesGiftStruct;
}
// type GiftUpdatedArgs = { level: bigint; updates: LibTypes.GiftUpdateStruct[] }

// Unknown
type UnknownArgs = { data: string; topics: string[] };

// -----------------------------------------
// Union of all ParsedEvent
// -----------------------------------------
export type ParsedEvent =
  // ResolverNFT
  | { contract: "ResolverNFT"; name: "GiftGranted"; args: GiftGrantedArgs; logIndex: number }
  | { contract: "ResolverNFT"; name: "GiftActivated"; args: GiftActivatedArgs; logIndex: number }

  // Marketing
  | { contract: "Marketing"; name: "BalanceUpdated"; args: BalanceUpdatedArgs; logIndex: number }
  | { contract: "Marketing"; name: "TokenReserveReplenishment"; args: TokenReserveReplenishmentArgs; logIndex: number }
  | { contract: "Marketing"; name: "DevBalanceReplenishment"; args: DevBalanceReplenishmentArgs; logIndex: number }
  | { contract: "Marketing"; name: "TokenBought"; args: TokenBoughtArgs; logIndex: number }
  | { contract: "Marketing"; name: "GiftUpgraded"; args: GiftUpgradedArgs; logIndex: number }
  | { contract: "Marketing"; name: "Frozen"; args: FrozenArgs; logIndex: number }
  | { contract: "Marketing"; name: "Unfrozen"; args: UnfrozenArgs; logIndex: number }
  | { contract: "Marketing"; name: "FreezeClaimed"; args: FreezeClaimedArgs; logIndex: number }
  | { contract: "Marketing"; name: "Deposit"; args: DepositArgs; logIndex: number }
  | { contract: "Marketing"; name: "Withdraw"; args: WithdrawArgs; logIndex: number }
  | { contract: "Marketing"; name: "LostProfit"; args: LostProfitArgs; logIndex: number }
  | { contract: "Marketing"; name: "AutoBuyStatus"; args: AutoBuyStatusArgs; logIndex: number }
  | { contract: "Marketing"; name: "BusinessSold"; args: BusinessSoldArgs; logIndex: number }

  // MyTree
  | { contract: "MyTree"; name: "UserPlaced"; args: UserPlacedArgs; logIndex: number }

  // ERC721
  | { contract: "ERC721"; name: "Transfer"; args: TransferArgs; logIndex: number }
  | { contract: "ERC721"; name: "Approval"; args: ApprovalArgs; logIndex: number }
  | { contract: "ERC721"; name: "ApprovalForAll"; args: ApprovalForAllArgs; logIndex: number }

  // DAO
  | { contract: "DAO"; name: "ProposalCreated"; args: ProposalCreatedArgs; logIndex: number }

  // Parameters
  | { contract: "Parameters"; name: "InitialParameters"; args: InitialParametersArgs; logIndex: number }
  | { contract: "Parameters"; name: "ParametersRanges"; args: ParametersRangesArgs; logIndex: number }
  // | { contract: "Parameters"; name: "ParametersUpdated"; args: ParametersUpdatedArgs; logIndex: number }
  | { contract: "Parameters"; name: "NewNFT"; args: NewNFTArgs; logIndex: number }
  // | { contract: "Parameters"; name: "NftUpdated"; args: NftUpdatedArgs; logIndex: number }
  | { contract: "Parameters"; name: "NftDisabledStatus"; args: NftDisabledStatusArgs; logIndex: number }
  | { contract: "Parameters"; name: "NewGiftNFT"; args: NewGiftNFTArgs; logIndex: number }
  // | { contract: "Parameters"; name: "GiftUpdated"; args: GiftUpdatedArgs; logIndex: number }

  // Unknown
  | { contract: "Unknown"; name: "Unknown"; args: UnknownArgs; logIndex: number };

// -----------------------------------------
// Contract interfaces
// -----------------------------------------
// const resolverNftIface = ResolverNFT__factory.createInterface();
// const marketingIface = Marketing__factory.createInterface();
// const myTreeIface = MyTree__factory.createInterface();
// const daoIface = DAO__factory.createInterface();
// const paramIface = Parameters__factory.createInterface();

const erc721Abi = [
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
  "event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId)",
  "event ApprovalForAll(address indexed owner, address indexed operator, bool approved)"
];
const erc721Iface = new Interface(erc721Abi);

// -----------------------------------------
// Main helper
// -----------------------------------------
export function parseAllEvents(receipt: TransactionReceipt): ParsedEvent[] {
  const parsedEvents: ParsedEvent[] = [];

  // for (const log of receipt.logs) {
  //   let parsed;

  //   // ResolverNFT
  //   try {
  //     parsed = resolverNftIface.parseLog(log);
  //     if (parsed) {
  //       switch (parsed.name) {
  //         case "GiftGranted":
  //           parsedEvents.push({
  //             contract: "ResolverNFT",
  //             name: "GiftGranted",
  //             args: { user: parsed.args.user, tokenId: parsed.args.tokenId, level: parsed.args.level },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "GiftActivated":
  //           parsedEvents.push({
  //             contract: "ResolverNFT",
  //             name: "GiftActivated",
  //             args: { user: parsed.args.user, tokenId: parsed.args.tokenId },
  //             logIndex: log.index
  //           });
  //           break;
  //       }
  //       continue;
  //     }
  //   } catch { }

  //   // Marketing
  //   try {
  //     parsed = marketingIface.parseLog(log);
  //     if (parsed) {
  //       switch (parsed.name) {
  //         case "BalanceUpdated":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "BalanceUpdated",
  //             args: {
  //               user: parsed.args.user,
  //               accumulativeBalance: parsed.args.accumulativeBalance,
  //               balance: parsed.args.balance,
  //               level: parsed.args.level,
  //               isAdd: parsed.args.isAdd,
  //               action: parsed.args.action
  //             },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "TokenReserveReplenishment":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "TokenReserveReplenishment",
  //             args: { amount: parsed.args.amount },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "DevBalanceReplenishment":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "DevBalanceReplenishment",
  //             args: { amount: parsed.args.amount, source: parsed.args.source },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "TokenBought":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "TokenBought",
  //             args: { user: parsed.args.user, tokenId: parsed.args.tokenId, level: parsed.args.level, autoBuy: parsed.args.autoBuy },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "GiftUpgraded":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "GiftUpgraded",
  //             args: { user: parsed.args.user, tokenIdOld: parsed.args.tokenIdOld, tokenIdNew: parsed.args.tokenIdNew, level: parsed.args.level },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "Frozen":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "Frozen",
  //             args: { user: parsed.args.user, amount: parsed.args.amount, deadline: parsed.args.deadline, index: parsed.args.index },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "Unfrozen":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "Unfrozen",
  //             args: { user: parsed.args.user, amount: parsed.args.amount, index: parsed.args.index, resolved: parsed.args.resolved },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "FreezeClaimed":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "FreezeClaimed",
  //             args: { user: parsed.args.user, amount: parsed.args.amount, index: parsed.args.index },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "Deposit":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "Deposit",
  //             args: { user: parsed.args.user, amount: parsed.args.amount, chainId: parsed.args.chainId },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "Withdraw":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "Withdraw",
  //             args: { user: parsed.args.user, amount: parsed.args.amount },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "LostProfit":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "LostProfit",
  //             args: { user: parsed.args.user, amount: parsed.args.amount },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "AutoBuyStatus":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "AutoBuyStatus",
  //             args: { user: parsed.args.user, status: parsed.args.status },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "BusinessSold":
  //           parsedEvents.push({
  //             contract: "Marketing",
  //             name: "BusinessSold",
  //             args: { oldOwner: parsed.args.oldOwner, newOwner: parsed.args.newOwner },
  //             logIndex: log.index
  //           });
  //           break;
  //       }
  //       continue;
  //     }
  //   } catch { }

  //   // MyTree
  //   try {
  //     parsed = myTreeIface.parseLog(log);
  //     if (parsed && parsed.name === "UserPlaced") {
  //       parsedEvents.push({
  //         contract: "MyTree",
  //         name: "UserPlaced",
  //         args: { user: parsed.args.user, sponsor: parsed.args.sponsor, up: parsed.args.up, isLeft: parsed.args.isLeft },
  //         logIndex: log.index
  //       });
  //       continue;
  //     }
  //   } catch { }

  //   // ERC721
  //   try {
  //     parsed = erc721Iface.parseLog(log);
  //     if (parsed) {
  //       switch (parsed.name) {
  //         case "Transfer":
  //           parsedEvents.push({
  //             contract: "ERC721",
  //             name: "Transfer",
  //             args: { from: parsed.args.from, to: parsed.args.to, tokenId: parsed.args.tokenId },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "Approval":
  //           parsedEvents.push({
  //             contract: "ERC721",
  //             name: "Approval",
  //             args: { owner: parsed.args.owner, approved: parsed.args.approved, tokenId: parsed.args.tokenId },
  //             logIndex: log.index
  //           });
  //           break;
  //         case "ApprovalForAll":
  //           parsedEvents.push({
  //             contract: "ERC721",
  //             name: "ApprovalForAll",
  //             args: { owner: parsed.args.owner, operator: parsed.args.operator, approved: parsed.args.approved },
  //             logIndex: log.index
  //           });
  //           break;
  //       }
  //       continue;
  //     }
  //   } catch { }

  //   // DAO
  //   try {
  //     parsed = daoIface.parseLog(log);
  //     if (parsed && parsed.name === "ProposalCreated") {
  //       parsedEvents.push({
  //         contract: "DAO",
  //         name: "ProposalCreated",
  //         args: {
  //           proposalId: parsed.args.proposalId,
  //           proposer: parsed.args.proposer,
  //           targets: parsed.args.targets,   // call as a function
  //           values: parsed.args[3],
  //           signatures: parsed.args.signatures,
  //           calldatas: parsed.args.calldatas,
  //           voteStart: parsed.args.voteStart,
  //           voteEnd: parsed.args.voteEnd,
  //           description: parsed.args.description
  //         },
  //         logIndex: log.index
  //       });
  //       continue;
  //     }
  //   } catch { }

  //   // Parameters

  //   try {
  //     parsed = paramIface.parseLog(log);
  //     if (parsed) {
  //       switch (parsed.name) {
  //         case "InitialParameters":
  //           parsedEvents.push({
  //             contract: "Parameters",
  //             name: "InitialParameters",
  //             args: {
  //               params: parsed.args.params
  //             },
  //             logIndex: log.index
  //           });
  //           break
  //         case "ParametersRanges":
  //           parsedEvents.push({
  //             contract: "Parameters",
  //             name: "ParametersRanges",
  //             args: {
  //               ranges: parsed.args.ranges
  //             },
  //             logIndex: log.index
  //           });
  //           break
  //         // case "ParametersUpdated":
  //         //   parsedEvents.push({
  //         //     contract: "Parameters",
  //         //     name: "ParametersUpdated",
  //         //     args: {
  //         //       updates: parsed.args.updates
  //         //     },
  //         //     logIndex: log.index
  //         //   });
  //         //   break
  //         case "NewNFT":
  //           parsedEvents.push({
  //             contract: "Parameters",
  //             name: "NewNFT",
  //             args: {
  //               index: parsed.args.index,
  //               nft: parsed.args.nft,
  //               ranges: parsed.args.ranges
  //             },
  //             logIndex: log.index
  //           });
  //           break
  //         // case "NftUpdated":
  //         //   parsedEvents.push({
  //         //     contract: "Parameters",
  //         //     name: "NftUpdated",
  //         //     args: {
  //         //       level: parsed.args.level,
  //         //       updates: parsed.args.updates
  //         //     },
  //         //     logIndex: log.index
  //         //   });
  //         //   break
  //         case "NftDisabledStatus":
  //           parsedEvents.push({
  //             contract: "Parameters",
  //             name: "NftDisabledStatus",
  //             args: {
  //               level: parsed.args.level,
  //               isDisabled: parsed.args.isDisabled
  //             },
  //             logIndex: log.index
  //           });
  //           break
  //         case "NewGiftNFT":
  //           parsedEvents.push({
  //             contract: "Parameters",
  //             name: "NewGiftNFT",
  //             args: {
  //               index: parsed.args.index,
  //               nft: parsed.args.nft,
  //               ranges: parsed.args.ranges
  //             },
  //             logIndex: log.index
  //           })
  //           break
  //         // case "GiftUpdated":
  //         //   parsedEvents.push({
  //         //     contract: "Parameters",
  //         //     name: "GiftUpdated",
  //         //     args: {
  //         //       level: parsed.args.level,
  //         //       updates: parsed.args.updates
  //         //     },
  //         //     logIndex: log.index
  //         //   });
  //       }
  //       continue;
  //     }
  //   } catch { }

  //   // Unknown
  //   parsedEvents.push({
  //     contract: "Unknown",
  //     name: "Unknown",
  //     args: { data: log.data, topics: [...log.topics] },
  //     logIndex: log.index
  //   });
  // }

  // parsedEvents.sort((a, b) => a.logIndex - b.logIndex);
  return parsedEvents;
}
