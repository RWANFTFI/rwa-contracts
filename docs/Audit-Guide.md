# RWA contracts: a guide for auditors

This document explains how the contracts in this repository work, so a reviewer can find their way through the code
and check its behavior. It describes what the code does; where the code and this text disagree, the code wins.

## 1. Overview

### 1.1 What the system does

The platform runs on BNB Smart Chain (BSC) and settles in USDT (BEP-20, 18 decimals).

- **Accounts and membership NFTs.** A user registers under a sponsor and buys a regular NFT of one of several levels.
  Each NFT has a price and an **income limit**: the most its owner can earn from the marketing. Gift NFTs (given by
  other users or by the company) and Ambassador NFTs exist beside regular ones. An NFT has a term; it is renewed by a
  purchase or by an automatic rebuy (AutoBuy).
- **Marketing.** Every NFT purchase is split by parameters: a sponsor bonus, a matching bonus to the sponsors above,
  a 22-level referral tree, the company and the Token Reserve. A share is paid only within the receiver's income
  limit; a missed share goes to the company or is frozen for a while.
- **Balances.** The diamond holds all user USDT itself and keeps internal ledgers: a withdrawable balance, an
  accumulative balance spent on NFT prices, the company balance and the Token Reserve balance. Withdrawals and other
  sensitive actions need a backend signature.
- **DA (DA v2).** DA is a non-transferable ERC-20 backed by USDT in a pool. Its price is pool liquidity divided by
  supply and never goes down. A user buys DA from the diamond balance within a limit derived from the NFT, directly or
  by a daily autobuy subscription, holds it in batches that are sold off in stages, can sell it or borrow USDT against
  it. A node contract collects USDT from fixed sources (Token Reserve tranches, fees, paid DAO requests) and pours it
  into the pool, which raises the price.
- **FinPro.** A line of investment products on the same accounts. The backend computes the marketing and passive
  income off chain; the contracts spend the diamond income limit, keep product balances and positions, and pay
  withdrawals from a reserve.
- **Raffles.** Users can raffle Gift NFTs and vouchers among participants chosen off chain; winners are picked with
  Chainlink VRF.
- **Governance.** A DAO voting with GovToken owns the diamond: code changes (diamond cuts), parameter changes within
  ranges fixed in code, bans and wallet changes go through proposals. Operational roles live in one AdminContract.

### 1.2 Components

```
            users                               backend: signer, relayer, keeper
              |                                              |
              v                                              v
  +-----------------------------------------+       +-------------------+
  | Diamond (EIP-2535)                      |------>| AdminContract     |  all roles
  |  accounts, referral tree, NFTs,         |       +-------------------+
  |  marketing, balances, vouchers,         |<------ DAO + GovToken: cuts, parameters, ban
  |  parameters, raffles, FinPro gateway    |
  +-----------------------------------------+
     |  takePayment / depositToUser          |  Token Reserve tranches,
     |  chargeSaleLimit, NFT data            |  paid DAO requests
     v                                       v
  +----------------------+  loan fees,   +----------------------+
  | TokenReserveV2       |  sales over   | DepositTRv2          |
  | DA pool and ERC-20   |-------------->| DA node              |
  | + external libraries |  limit, ...   |                      |
  | + reader (views)     |<--------------|                      |
  +----------------------+     pours     +----------------------+

  FinPro: FinLedger --(consumeLimitForFinPro)--> diamond
          FinLedger --> FinCoreInvestV2 (positions), FinClaim (payout reserve)
          FinTree (FinPro tree), FinParams (parameters); diamond --(depositToFinPro)--> product
```

Every contract resolves roles through the AdminContract the diamond points at, and identifies a user by the diamond
user id (`uint64`), not by the wallet. The diamond, the DA pool and the DA node are the core of the system; the
NFT, voucher and governance contracts are plain contracts driven by the diamond or by the DAO.

### 1.3 Actors

| Actor | What it does |
|---|---|
| User | Deposits and withdraws USDT, buys NFTs and DA, sells and borrows DA, joins FinPro products and raffles |
| Backend signer | Signs user actions that need off-chain checks (withdrawals, gifts, FinPro, raffles) |
| Backend relayer and keeper | Sends batches: freezes, renewals, DA slot processing and auto sale, node pours, FinPro batches, raffle commits, DAO executions |
| Admin panel | Operational settings within code bounds: transaction fee, Gift NFT types, DA switches, node pour settings |
| Company multisig | `SECURED_ROLE` and the FinPro admin roles, the holder of company balances, the FinPro proxy admin |
| DAO | Owns the diamond; parameters, bans, wallet changes, DA loans and promos, upgrades |

Section 7 lists every role and every other authority with what it can do.

### 1.4 Conventions

- Amounts are in USDT base units (18 decimals). Fees and shares are per mille (`1000` = 100%) unless stated.
- DA time is counted in DA days; the mainnet timing profile is fixed in code for chain id 56 (section 5.9).
- The diamond keeps its state in fixed storage slots (`keccak256("diamond.standard.<area>.storage")`); proxies use
  ERC-7201 namespaces. All storage structs are append-only.
- "The backend" is the company's off-chain service. Its keys and senders hold roles in the AdminContract.

### 1.5 How to read this document

| Section | Content |
|---|---|
| 2 | Every contract with its form and whether it changed against the version live on mainnet |
| 3 | Diamond core: accounts, the tree, NFTs, the purchase split, the income limit, freezes, AutoBuy, the NFT term |
| 4 | Diamond payments, parameters and their DAO ranges, backend signatures, raffles, governance |
| 5 | DA v2: the pool, its libraries and reader, the node, the interface with the diamond |
| 6 | FinPro contracts |
| 7 | Roles, upgradeability, off-chain dependencies, switches |
| 8 | Known limitations and intended behavior |
| 9 | Build, test, and what each test file covers |

A review of DA v2 alone needs sections 5, 7 and 8, plus the diamond functions listed in 5.12.

### 1.6 Repository layout

| Path | Content |
|---|---|
| `contracts/` | All contracts; `contracts/test/` and `contracts/sim/` are test-only |
| `test/` | Hardhat tests (TypeScript), `test/utils/` fixtures and helpers, `test/fixtures/` data |
| `scripts/sim/dav2/` | The TypeScript reference model of DA v2 and its random-run generator, used by the tests |
| `scripts/sim/treeDepthGas.ts` | Gas of a first NFT purchase deep in the tree (8, item 3) |
| `scripts/raffle/` | Raffle math shared with the tests, and the generator of the raffle reference vector |
| `scripts/helpers/` | Helpers used by the tests (DA timing profiles, NFT parameter splitting, pool libraries) |
| `scripts/upgrades/checkStorageLayout.ts`, `storage-layout/` | The storage layout guard and its baselines |
| `utils/` | NFT level tables and the role list used by the tests |

## 2. Contract inventory

Paths are relative to `contracts/`. Status compares each file with the source of the version live on BSC mainnet: the `main` branch of this repository, commit `c318380`, where the same files sit at the repository root.

Deployment forms: **facet** is a diamond facet. **internal lib** is a library inlined into its callers. **external lib** is a library deployed separately and linked. **TUP impl** is the implementation behind a transparent upgradeable proxy. **plain** is a contract deployed without a proxy. **interface** is never deployed. **test-only** never goes to mainnet.

`new*` means the file is missing from that commit, but an earlier version of it is already deployed on mainnet from this repository. The current file differs from the deployed one.

### Core, tokens, DA

| Path | Purpose | Form | Status |
|---|---|---|---|
| `AdminContract.sol` | Shared role registry (OZ `AccessControlEnumerable`). It makes `SECURED_ROLE` the admin of `ADMIN_ROLE`, `SERVICE_ROLE`, `SIGNER_ROLE` and `MINTER_ROLE` | plain | unchanged |
| `DAO.sol` | OZ Governor over GovToken votes: wrappers for `diamondCut` and ProxyAdmin upgrades, `execute` gated by `SERVICE_ROLE`, `claimInactive` | plain | unchanged |
| `GovToken.sol` | DAO vote token with 6 decimals. Only allowed senders can transfer, holders delegate to themselves only, and the DAO can force a transfer | plain | unchanged |
| `RegularNFT.sol`, `GiftNFT.sol`, `AmbNFT.sol`, `Voucher.sol` | ERC-721 collections that only the diamond mints, moves and burns (`onlyDiamond`) | plain | unchanged |
| `TokenReserve.sol` | DA v1 pool (stacks, auto-sell, loans). The diamond points to TokenReserveV2 after the upgrade | TUP impl | changed: caller check on `deposit`, one loan per stack, `takePayment` with an action label, NatSpec |
| `DepositTR.sol` | DA v1 node feeding TokenReserve v1 | plain | unchanged |
| `TokenReserveV2.sol` | DA v2 pool: non-transferable DA backed by USDT, a limit that opens over a window, slot autobuy, promos, batches with auto sale, manual sale, loans | TUP impl; links `LibDaSubscription` and `LibDaBatch`; immutable `reader` | new |
| `TokenReserveV2Reader.sol` | Views of the pool that need nothing from the diamond, reached by DELEGATECALL from the pool's `fallback` | plain, one per implementation | new |
| `DepositTRv2.sol` | DA v2 node: counts USDT that comes from fixed sources and pours shares of it into the pool. It has no withdrawal | TUP impl | new |
| `tokenreserve/LibDaSubscription.sol` | Slot autobuy: one shared purchase per slot per DA day, catch-up, scheduling | external lib | new |
| `tokenreserve/LibDaBatch.sol` | Batches, auto-sale stages, manual sale, loans, the timing profile check | external lib | new |
| `tokenreserve/LibDaLimit.sol` | Cycle limit and its daily opening over the window | internal lib | new |
| `tokenreserve/LibDaSettlement.sol` | Settlement of a user's processed slot schedule | internal lib | new |
| `tokenreserve/LibDaStorage.sol` | Pool storage (ERC-7201), constants (144 slots, `MAX_MINTED` of 21 million DA), timing getters | internal lib | new |

### Diamond

| Path | Purpose | Form | Status |
|---|---|---|---|
| `diamond/Diamond.sol` | EIP-2535 proxy: its `fallback` delegatecalls the facet that serves the selector | plain | unchanged |
| `diamond/facets/DiamondCutFacet.sol` | `diamondCut`, owner only | facet | unchanged |
| `diamond/facets/DiamondLoupeFacet.sol`, `OwnershipFacet.sol`, `TreeFacet.sol` | Loupe and ERC-165; ERC-173 owner; tree views | facet | unchanged |
| `diamond/facets/AdminFacet.sol` | Holder calls (balance claims, tranche to the DA node, holder change, native fee withdrawal), tx fee, Gift and Ambassador NFT minting | facet | changed |
| `diamond/facets/MarketingFacet.sol` | NFT purchase, upgrades and rebuy, each with the marketing distribution | facet | changed |
| `diamond/facets/ParametersFacet.sol` | NFT types and parameters: admin and DAO setters with range checks, getters | facet | changed |
| `diamond/facets/PaymentFacet.sol` | Deposits, withdrawals, vouchers, DAO request payment, check purchases, and the DA pool callbacks (`takePayment`, `chargeSaleLimit`) | facet | changed |
| `diamond/facets/ResolverFacet.sol` | Gift activation and transfers, voucher transfer, NFT info, internal NFT steps (`onlySelf`) | facet | changed |
| `diamond/facets/ViewFacet.sol` | Getters: users, balances, linked contracts, DAO, signature switch | facet | changed |
| `diamond/facets/AccountFacet.sol` | The user's own account settings: business sale, AutoBuy, unfreeze, renewal by term, term views, `createUser` (`onlySelf`) | facet | new |
| `diamond/facets/DaoFacet.sol` | DAO calls: `setDAO`, `setBanStatus`, `setUserEarnLevels`, `changeWallet`, `signatureVerifyStatus` | facet | new |
| `diamond/facets/ServiceFacet.sol` | Backend batches (`SERVICE_ROLE`): freezes, deposits to users, vouchers, accumulative balances, renewals, id events | facet | new |
| `diamond/facets/FinProFacet.sol` | FinPro consent and the limit spend by FinLedger; deposits from the balance into FinPro products | facet | new |
| `diamond/facets/RaffleFacet.sol` | Gift NFT and voucher raffles drawn with Chainlink VRF v2.5 | facet | new |
| `diamond/facets/TestingFacet.sol` | Helpers that write state directly, mostly without access control | test-only facet | new |
| `diamond/StorageLayoutProbe.sol` | Compile-only probe for the storage layout check | never deployed | new |
| `diamond/libraries/Modifiers.sol` | Base of the facets: `onlySelf`, `onlyRole`, `notBanned`, `onlyHolder`, `onlyDAO`, `onlyTokenReserve`, `payFee`, a shared `nonReentrant` | abstract base | changed |
| `diamond/libraries/LibDiamond.sol`, `LibTreeLogic.sol` | Diamond storage, owner and cut logic; tree placement and walks | internal lib | unchanged |
| `diamond/libraries/LibMarketingLogic.sol` | Accounts, purchases, sponsor, matching and tree payouts, freezes, AutoBuy, renewals, wallet change, business sale | internal lib | changed |
| `diamond/libraries/LibPaymentLogic.sol` | Balances, deposits, withdrawals, fees, vouchers, holder, node transfers, check purchases, sale limit charge | internal lib | changed |
| `diamond/libraries/LibParametersLogic.sol` | Parameter store by key, DAO ranges, sum checks, migration from the old struct, DA defaults | internal lib | changed |
| `diamond/libraries/LibResolverLogic.sol`, `LibVoucherLogic.sol` | NFT minting, gifts, Ambassador NFTs, DA NFT price; voucher spend, transfer, burn | internal lib | changed |
| `diamond/libraries/LibSignatureLogic.sol` | EIP-712 backend signature check, one-time digests, the verification switch | internal lib | changed |
| `diamond/libraries/LibConstants.sol`, `LibErrors.sol`, `LibEvents.sol`, `LibTypes.sol` | Constants, errors, events, types | internal lib | changed |
| `diamond/libraries/LibMembershipLogic.sol`, `LibRaffleLogic.sol` | NFT term and renewal flag; raffle life cycle | internal lib | new |
| `diamond/storage/LibMarketingStorage.sol`, `LibTreeStorage.sol`, `LibFarmingStorage.sol` | Users, balances, freezes; tree; legacy farming state (no facet reads it now) | internal lib | unchanged |
| `diamond/storage/LibParametersStorage.sol`, `LibResolverStorage.sol` | Parameters (key store appended); NFT registry, vouchers, DA prices | internal lib | changed |
| `diamond/storage/LibAmlStorage.sol`, `LibFinProStorage.sol`, `LibMembershipStorage.sol`, `LibRaffleStorage.sol`, `LibRequestStorage.sol` | Check purchases; FinPro ledger, consent, products; NFT terms; raffles; paid DAO requests | internal lib | new |
| `diamond/upgradeInitializers/DiamondInit.sol` | Initializer of a new diamond | cut initializer | changed |
| `diamond/upgradeInitializers/UpgradeInit_AddSanctions.sol` | Stores the sanctions list address | cut initializer | unchanged |
| `diamond/upgradeInitializers/UpgradeInit_DAv2.sol`, `UpgradeInit_Membership.sol`, `UpgradeInit_DaSaleFees.sol`, `UpgradeInit_DaBuyFeeRange.sol`, `UpgradeInit_DaLoanFee.sol`, `UpgradeInit_FinProDepositFee.sol`, `UpgradeInit_DaPool.sol`, `UpgradeInit_NftBaseUrl.sol` | Upgrade initializers (see 7.2) | cut initializer | new |
| `diamond/interfaces/IDiamondCut.sol`, `IDiamondLoupe.sol`, `IERC165.sol`, `IERC173.sol`, `IMarketingFacet.sol` | Standard and facet interfaces | interface | unchanged |
| `diamond/interfaces/IParametersFacet.sol`, `IPaymentFacet.sol`, `IResolverFacet.sol`, `IViewFacet.sol` | Facet interfaces | interface | changed |
| `diamond/interfaces/IAccountFacet.sol`, `IFinProFacet.sol` | Facet interfaces | interface | new |

These mainnet files no longer exist: `diamond/facets/FarmingFacet.sol`, `diamond/libraries/LibFarmingLogic.sol` and `diamond/libraries/LibUtility.sol` (the sanctions check). The DA v2 cut removes the selectors that no listed facet serves (see 7.2).

### FinPro line, products, utilities, interfaces

| Path | Purpose | Form | Status |
|---|---|---|---|
| `products/FinTree.sol` | Binary FinPro tree keyed by the diamond user id. Only writers place users | TUP impl | new* |
| `products/FinParams.sol` | FinPro marketing parameters, stored, validated and versioned for the backend | TUP impl | new |
| `products/FinLedger.sol` | Spends the income limits of consenting users, keeps product marketing balances, handles compounds and passive and refund requests, enforces daily caps, can pause | TUP impl | new |
| `products/FinClaim.sol` | Payout reserve and withdrawal requests: funded by the relayer, claimed by signature, expired ones swept | TUP impl | new |
| `products/FinCoreInvestV2.sol` | FinCore product: tree entry, deposits into positions, position hooks for FinLedger, `withdrawFunds` | TUP impl | new |
| `products/FinCoreInvest.sol` | Claim-spot entry into FinTree by signature. Holds no funds | plain | new* |
| `FinPro.sol` | Standalone investment product (`FINFLOW_*` roles): position NFT, auto-reinvest, claims from a reserve, refunds, sanctions check on `createNFT` | plain | new* |
| `FinProNFT.sol` | Soulbound ERC-721 that FinPro creates in its constructor and owns | plain | new* |
| `products/CardsPaymasterRWA.sol` | Card payout pool: signed claims from a reserve, capped operational withdrawals | plain | new* |
| `utility/CheckerAML.sol` | Payment point for checks. The diamond pays check purchases to its `recipient` | plain | new* |
| `utility/SanctionsList.sol` | Sanctions list mock that anyone may edit (its NatSpec says test networks only) | test-only | new |
| `interfaces/IAdminContract.sol`, `IDAO.sol`, `IDepositTR.sol`, `IGiftNFT.sol`, `IGovToken.sol`, `INFT.sol`, `ISanctionsList.sol`, `IVoucher.sol` | Interfaces | interface | unchanged |
| `interfaces/ITokenReserve.sol` | DA v1 pool interface | interface | changed |
| `interfaces/ICheckerAML.sol`, `IDepositTRv2.sol`, `IFinClaim.sol`, `IFinParams.sol`, `IFinProduct.sol`, `IFinTree.sol`, `ITokenReserveV2.sol`, `IVRFV2PlusWrapper.sol` | Interfaces | interface | new |
| `interfaces/Staking/IPool.sol` | External pool interface imported by `TokenReserve.sol` but missing from commit `c318380` | interface | new |

### Test-only

| Path | Purpose |
|---|---|
| `USDT.sol` | USDT mock with 18 decimals and open `mint`/`massMint` |
| `sim/SubscriptionSim.sol` | Prototype of the slot subscription, compared against the TypeScript reference model |
| `test/AdminContractSwitch.sol` | Cut initializer that points the diamond at another AdminContract |
| `test/ParametersMigrationHarness.sol` | Parameters storage in its pre-migration shape, used to test `migrate()` |
| `test/PoolMock.sol` | Stand-in for TokenReserveV2 |
| `test/ReenteringFinProduct.sol`, `test/ReentrantReceiver.sol` | Reentrancy probes (product callback, `onERC721Received`) |
| `test/RejectingHolder.sol` | A holder that rejects the native coin (fee forwarding) |
| `test/TokenReserveV2Harness.sol` | TokenReserveV2 with the diamond replaced by the reference model's world. It exceeds the EVM size limit |
| `test/VRFWrapperMock.sol` | Chainlink VRF v2.5 wrapper mock (native payment) |
| `diamond/facets/TestingFacet.sol`, `diamond/StorageLayoutProbe.sol` | Listed above |

## 3. Diamond core: accounts and the marketing engine

This part of the EIP-2535 diamond (`contracts/diamond`) keeps user accounts, the referral tree, the membership NFTs and the marketing engine. The marketing engine splits each NFT purchase between the buyer's uplines, the company and the Token Reserve. All amounts are USDT with 18 decimals (BSC USDT). All shares are per mille: `LibConstants.DENOMINATOR = 1000`. The transaction fee (`txFee`) is paid in the native coin.

### 3.1 Code map

| Component | Path | Role in this part |
|---|---|---|
| `MarketingFacet` | `contracts/diamond/facets/MarketingFacet.sol` | `buyNFT`, `upgradeRegular`, `upgradeGift`, `reBuy` |
| `AccountFacet` | `contracts/diamond/facets/AccountFacet.sol` | `sellBusiness`, `toggleAutoBuy`, `tryUnfreeze`, `setAutoRenew`, term and renewal consent getters |
| `ResolverFacet` | `contracts/diamond/facets/ResolverFacet.sol` | Gift activation and transfers, NFT info, NFT steps of purchases (`onlySelf`) |
| `ServiceFacet` | `contracts/diamond/facets/ServiceFacet.sol` | Backend batches: `claimFreezes`, `autoRenewExpired`, `withdrawAccumulative`, `depositToUser`, `emitUserIds` |
| `AdminFacet` | `contracts/diamond/facets/AdminFacet.sol` | Gift and Ambassador NFT minting, txFee, holder claims |
| `DaoFacet` | `contracts/diamond/facets/DaoFacet.sol` | Ban, personal depth, wallet change, signature switch |
| `ParametersFacet` | `contracts/diamond/facets/ParametersFacet.sol` | NFT types and parameters (DAO / admin setters, getters) |
| `TreeFacet`, `ViewFacet` | `contracts/diamond/facets/` | Read-only getters |
| `LibMarketingLogic` | `contracts/diamond/libraries/` | Accounts, purchase split, accruals, freezes, AutoBuy |
| `LibTreeLogic` | same | Tree placement and upline walks |
| `LibResolverLogic` | same | NFT registry: mint, upgrade, gifts, ambassador NFTs, wallet moves |
| `LibMembershipLogic` | same | NFT term (expiry) |
| `LibPaymentLogic` | same | Balance changes, price payment, company and Token Reserve ledgers |
| Storage | `contracts/diamond/storage/` | `LibMarketingStorage` (accounts, balances, freezes), `LibTreeStorage`, `LibResolverStorage` (NFT registry, vouchers, DA prices), `LibMembershipStorage`, `LibParametersStorage` |
| NFT contracts | `contracts/RegularNFT.sol`, `contracts/GiftNFT.sol`, `contracts/AmbNFT.sol` | ERC-721 tokens driven by the diamond |

Each storage library uses its own fixed slot (`keccak256("diamond.standard.<name>.storage")`). The structs are append-only.

### 3.2 Access control

`contracts/diamond/libraries/Modifiers.sol`:

- `payFee`: `msg.value` must equal `MarketingStorage.txFee` (`WrongValue`). The value is forwarded to `MarketingStorage.holder` before the function body runs; a failed transfer does not revert (4.2).
- `notBanned`: reverts `UserBanned` if the caller's account is banned. An address without an account resolves to id 0, and id 0 can never be banned.
- `nonReentrant`: one lock flag in `DiamondStorage`, shared by all facets.
- `onlyRole(role)`: roles are held in the external admin contract (`ds.contracts.adminContract.hasRole`).
- `onlyDAO`: `msg.sender == ds.contracts.dao`.
- `onlyHolder`: `msg.sender == MarketingStorage.holder`.
- `onlySelf`: `msg.sender == address(this)`. Used for the internal NFT steps, which `LibMarketingLogic` calls as `IResolverFacet(address(this)).processRegularBought(...)`.

Backend signatures (`LibSignatureLogic.verify`) are EIP-712 signatures. The domain is `"Marketing"`, with the version, the chain id and the diamond address. The signer must hold `SIGNER_ROLE`. A signature is valid up to `deadline` inclusive. Each digest can be used only once (`ds._usedHashes`), and there is no nonce. The DAO can turn the check off with `DaoFacet.signatureVerifyStatus(false)`. While it is off, `verify` returns at once: every signed action runs with no check, and no digest is marked as used.

| Entry point | Access | Reentrancy lock |
|---|---|---|
| `buyNFT`, `upgradeRegular`, `upgradeGift`, `reBuy` | user, `notBanned`, `payFee` | yes |
| `activateGift` | user, `notBanned`, `payFee` | yes |
| `giftNFT` | user, `notBanned`, `payFee`, backend signature | no |
| `sendGiftBatch` | user, `notBanned`, `payFee`, backend signature | yes |
| `sellBusiness` | user, `notBanned`, `payFee`, backend signature, `BusinessSale != 0` | yes |
| `toggleAutoBuy`, `tryUnfreeze`, `setAutoRenew` | user, `notBanned`, `payFee` | no |
| `claimFreezes`, `withdrawAccumulative`, `depositToUser`, `emitUserIds` | `SERVICE_ROLE` | no |
| `autoRenewExpired` | `SERVICE_ROLE` | yes |
| `setBanStatus`, `setUserEarnLevels` | `onlyDAO` | no |
| `changeWallet` | `onlyDAO` | yes |
| `applyParameterUpdates`, `changeNFT`, `setDisabledStatus`, `setTxFeeRanges` | `onlyDAO` | no |
| `addGiftNFT`, `changeGiftNFT`, `setTxFee`, `transferAmb` | `ADMIN_ROLE` | no |
| `mintGiftNFT` | `MINTER_ROLE` | yes |
| `mintAmb` | `MINTER_ROLE` | no |
| `claim`, `trancheToNode`, `changeHolder`, `withdrawNative` | `onlyHolder` | no |
| `processRegularBought`, `processRegularUpgrade`, `processGiftUpgrade`, `createUser` | `onlySelf` | no |

### 3.3 Money model

Marketing money is kept in ledgers inside the diamond. A purchase, a split and an accrual only change these ledgers. No USDT moves.

| Ledger | Storage | Meaning |
|---|---|---|
| `User.balance` | `MarketingStorage.users[id]` | Withdrawable balance |
| `User.accumulativeBalance` | same | Accumulative balance: spent on NFT prices or transferred (see below), never withdrawn |
| `devBalance` | `MarketingStorage` | Company balance |
| `tokenReserveBalance` | `MarketingStorage` | Token Reserve balance, kept inside the diamond |
| `Freeze.amount` | `MarketingStorage.freezes[id][i]` | Sponsor bonus held for 72 h (see Freezes) |
| `Voucher.value` | `ResolverStorage.vouchers[tokenId]` | Prepaid value: `buyVoucher` debits the balance and mints a voucher |

USDT enters the diamond through `PaymentFacet.deposit` (signed), `ServiceFacet.depositToUser`, `PaymentFacet.depositToTokenReserve`, and the DA-side calls `reduceLimit` and `chargeSaleLimit`. It leaves the diamond through:

- `PaymentFacet.withdraw` (signed; `WithdrawalFee` is credited to `tokenReserveBalance`);
- `AdminFacet.claim(amount, isTokenReserve)` to the holder, from `devBalance` or `tokenReserveBalance`;
- `AdminFacet.trancheToNode`: `tokenReserveBalance` to the DA node;
- `takePayment` to TokenReserve;
- other modules outside this part.

Invariant for the flows in this part: the diamond's USDT balance is at least Σ `balance` + Σ `accumulativeBalance` + `devBalance` + `tokenReserveBalance` + Σ unresolved `Freeze.amount` + Σ live `Voucher.value`. `test/Marketing.ts` ("Full withdraw") checks the equality without vouchers.

### 3.4 Accounts

**Ids.**

- `LibMarketingLogic.createUser(address)` gives an address the id `MarketingStorage.nextId++` the first time the address is used, and emits `UserCreated(user, userId)`.
- `DiamondInit` sets `nextId = 1` and registers the tree root as id 1.
- Id 0 means "no account". `identity.userToId` and `identity.idToUser` map the wallet to the id and back.
- All per-user state is keyed by the id, not the wallet: balances, limit, freezes, tree node, NFT ownership (`ResolverStorage.owners[id]`), term, flags, ban and personal depth.

Ids are issued on:

- a signed deposit (`PaymentFacet.deposit`);
- a backend deposit (`ServiceFacet.depositToUser`);
- a first purchase (`buyNFT`);
- a gift activation (`activateGift`).

The last two also place the user in the tree through `LibMarketingLogic.register`, which also pushes an empty freeze at index 0.

An account created by a deposit has an id and a balance but no tree node and no NFT. It cannot be named as a sponsor: `LibTreeLogic.registerUser` requires `treeUsers[sponsor].active`, else it reverts `NoReferal`. `ServiceFacet.emitUserIds(fromId, toId)` emits `UserCreated` again with the current wallet for a range of ids. It changes no state, and lets the backend rebuild the id map from events.

**`User` struct** (`LibTypes.User`):

| Field | Meaning |
|---|---|
| `balance` | Withdrawable balance |
| `accumulativeBalance` | Accumulative balance |
| `tokenId` | Current NFT (mirrors `ResolverStorage.owners`) |
| `limit` | Income limit left |
| `earnedByRef` | Total purchase price of the user's direct referrals (used by Matching) |
| `autoBuys` | AutoBuy attempts left |
| `lastAction` | Start of the accumulative idle timer |
| `autoBuyEnabled` | AutoBuy switch |
| `isBanned` | Ban flag |
| `earnLevelsOverride` | Personal tree depth, 0 = use the NFT's depth |

**Wallet change.** `DaoFacet.changeWallet(newOwner, oldOwner)` is DAO only. `sellBusiness(newOwner, deadline, sig)` is called by the user. Both call `LibResolverLogic.changeUserAddress`, which:

1. Requires a non-zero `newOwner` (`ZeroAddress`), that `newOwner` has no id (`UserExists`) and that `oldOwner` has one (`UserNotExists`).
2. Moves the id: `userToId[new] = id`, `userToId[old] = 0`, `idToUser[id] = new`.
3. Calls `TokenReserve.changeWallet(old, new)`, which moves the DA token balance.
4. Moves the account NFT: a regular NFT through `RegularNFT.send`; an activated gift through `GiftNFT.sendGift`, which reverts `TooManyGifts` if `newOwner` already holds `GiftHoldLimit` gifts.

The id-keyed state goes with the id. Wallet-held tokens stay on the old wallet: vouchers, not activated gifts and Ambassador NFTs. The old address can later get a new id.

`sellBusiness` has more conditions:
- `BusinessSale` must be non-zero, else `AccessRestricted`.
- The signature covers `SellBusiness(sender, newOwner, deadline)`.
- `BusinessSaleFee` is debited from the seller's `balance` (not the accumulative one) and credited to `tokenReserveBalance`.
- No payment between buyer and seller happens on chain.
- The account moves to a new owner, so the seller's switches that spend the balance on NFT purchases are turned off:
  AutoBuy (`UserFlagSet(AUTO_BUY, false)`) and the renewal by term with its consent (`LibMembershipLogic.resetAutoRenew`,
  `AutoRenewSet(userId, false, 0, 0, 0)`), each event only if the switch was on. The FinPro consent, the DA autobuy
  budget, the term and the personal depth stay. `changeWallet` keeps all of them.

Events: `WalletAddressSwapped(old, new)` or `BusinessSold(old, new)`.

**Ban.** `DaoFacet.setBanStatus(user, status)` is DAO only and reverts for an address without an account. It emits `UserBanStatus`. A banned account:
- cannot call any `notBanned` entry point (all user actions above, plus withdraw and deposit);
- receives nothing from distributions: `distributeToUser` returns `(0, 0)` for a banned user;
- is skipped in Matching and the tree, and the next upline takes the level;
- loses its whole sponsor share to the company;
- is never AutoBought or renewed (`RenewSkip.BANNED`);
- takes no user action in TokenReserveV2 (`UserBanned`, 5.13); its slot purchases and auto-sale stages go on.

A banned account can still be named as a sponsor, and its freezes can still be claimed by the backend. The flag is kept by id, so it stays across a wallet change.

### 3.5 Referral tree

`LibTreeStorage.treeUsers[id]` is a `LibTypes.Tree {up, left, right, sponsor, active}`. Each user has two links:

- `sponsor`: the referrer given at registration. It is used for the sponsor bonus, Matching, and the shares of claimed freezes and expired accumulative balances.
- `up` / `left` / `right`: the place in a binary tree, used for the 22-level tree distribution.

**Placement** (`LibTreeLogic._findPosition`) starts at the sponsor:
- If `left` is free, the user goes there; else if `right` is free, there.
- Otherwise it moves down into the child with fewer descendants, choosing the left child on a tie (`subTreeUserAmount`), and repeats.

`_incrementUp` then adds 1 to `subTreeUserAmount` of every ancestor up to the root. The event is `UserPlaced(user, sponsor, up, isLeft)`.

**Root.** `DiamondInit._initMarketing` registers `treeRoot` as id 1 with sponsor 0, skipping the sponsor check, under the virtual node 0. It mints the root a regular NFT of level 0. `regularTypes[0]` is an empty placeholder (price 0, limit 0, depth 0), so the root has no income limit and earns nothing. Its shares are lost by the limit rules below.

**Walks.** `getSponsor(id)` returns `Tree.sponsor`. `getUpperUsers(from, n)` returns up to `n` `up` ancestors, padded with 0. `TreeStorage.maxDepth` (22) is set at init and never read. The tree has no depth limit. The distribution depth is the literal 22 in `_distributeTree`, which equals `LibConstants.TREE_LEVELS`.

**Personal earn depth.** `DaoFacet.setUserEarnLevels(user, levels)` is DAO only, takes 0 to 22 (`OutOfRange` above 22) and requires an account. It writes `User.earnLevelsOverride` and emits `UserEarnLevelsChanged(user, old, new)`.

- A non-zero value replaces the NFT's `earnLevels`, up or down. 0 goes back to the NFT's value.
- It applies only to the tree distribution (`LibMarketingLogic._earnLevels`). That includes the decision to AutoBuy an upline without a limit.
- It does not apply to the sponsor bonus or Matching.
- `ViewFacet.getUserEarnLevels` returns the effective depth.

### 3.6 NFT kinds

The registry is `ResolverStorage.registeredTokens[tokenId] = {owner (id), level, typeNFT, isActive}`, plus `owners[id]`, the one account NFT per id. `TypeNFT` is `NONE`, `REGULAR` or `GIFT`. `getUserTokenInfo` reads an account without an NFT as a Gift NFT of level 0. Code that checks for `GIFT` therefore also catches accounts without an NFT, for example `transferAccumulative` and the gift split in `withdrawAccumulative`.

**Regular NFT types** (`ParametersStorage.regularTypes`, `LibTypes.NFT`). Index 0 is the root placeholder. Levels 1..N are pushed only by `LibParametersLogic.init`; no function adds a level later.

| Field | Meaning | Who can change |
|---|---|---|
| `price` | Price of a purchase, upgrade, rebuy or AutoBuy at this level (current value at the time of the purchase) | DAO `changeNFT`, within the per-level range |
| `limit` | Income limit written by a purchase | DAO `changeNFT` |
| `autoBuys` | AutoBuy attempts written by `buyNFT` / `upgradeRegular` / `upgradeGift` | DAO `changeNFT` |
| `earnLevels` | Tree depth paid to the holder | DAO `changeNFT` |
| `farmingTime`, `miningTime`, `periods` | Used by other modules | DAO `changeNFT`, `setFarmingPeriods` |
| `supply` | Cap on `ResolverStorage.minted[level]` | fixed after init |
| `unlocksAfter` | Level not purchasable before this time | fixed after init |
| `isDisabled` | Closed level: no purchase, upgrade, rebuy, AutoBuy or renewal at it | DAO `setDisabledStatus` |

`minted[level]` counts every `buyNFT`, every upgrade to the level and every gift upgrade to the level. It is never decreased. Rebuys and AutoBuys do not count.

**Gift NFT types** (`giftTypes`, `LibTypes.GiftNFT`): `price` (not used by any flow; returned by `getUserTokenInfo`), `limit`, `supply`, `accumulativePercent`, `earnLevels`, `allowedUpgradeLevel`. `ADMIN_ROLE` adds types with `addGiftNFT` and changes `price`, `limit` (lower bound only) and `supply` with `changeGiftNFT`.

- **Mint**: `AdminFacet.mintGiftNFT` (`MINTER_ROLE`) mints per level and recipient while `giftsMinted[level] + amount <= supply`. Each token is registered as `GIFT` with `isActive = false` and emits `GiftGranted(to, tokenId, level)`. The hold limit is not checked here.
- **Transfer**: `giftNFT` and `sendGiftBatch` need a backend signature. The caller must own the gift; the gift must not be activated (`GiftActive`) or locked as a raffle prize; the recipient must hold fewer than `GiftHoldLimit` gifts (`TooManyGifts`). `GiftPrice` per gift is debited from the sender's `balance` and credited to `tokenReserveBalance`.
- **Activation**: `activateGift(tokenId, referal)`. The caller must own the gift, not be in the tree yet (`UserExists`), and name a sponsor that is in the tree (`NoReferal`). The caller is registered under the sponsor. The account gets `limit = gift.limit`, the gift becomes the account NFT (`isActive = true`), and the term starts (`GiftTerm`). Events: `GiftActivated`, `MembershipRenewed(GIFT_ACTIVATION)`. Activation is free (only the txFee) and pays no one. Since an account is placed in the tree only once, an account activates at most one gift and never activates a gift once it holds a regular NFT.
- **Rights**: a gift holder earns from the tree down to the gift's `earnLevels`. Its accruals use the gift's `accumulativePercent`. It has no AutoBuy attempts and cannot `reBuy` (`WrongType`). When its limit is used up, more limit comes only from `upgradeGift`.
- **Upgrade**: `upgradeGift(level, vouchers)` replaces the gift with a regular NFT. `processGiftUpgrade` mints a new regular token, burns the gift and deletes its registration. An active gift needs `level >= allowedUpgradeLevel` (`LowLevel`); an expired gift may take any level. The full regular price is paid and split as a non-first purchase.

**Ambassador NFTs.** `AdminFacet.mintAmb(user)` (`MINTER_ROLE`) requires that the user's account NFT is `REGULAR`. `transferAmb(to, tokenId)` (`ADMIN_ROLE`) requires that `to` holds `ADMIN_ROLE` or a regular NFT. Events: `AmbassadorGranted`, `AmbassadorRevoked`. They are not registered in `registeredTokens` and have no effect on the marketing logic.

**NFT contracts.** `RegularNFT`, `GiftNFT` and `AmbNFT` are OpenZeppelin ERC-721 contracts. `_update` is overridden with `onlyDiamond`, so only the diamond can mint, transfer (`send` / `sendGift`) or burn. A user's `transferFrom` reverts. Regular ids are odd (1, 3, 5, …) and gift ids are even (2, 4, …), so they never collide in the shared `registeredTokens` mapping. Ambassador ids are sequential from 1. `safeMint` and `send` call `onERC721Received` on contract receivers.

### 3.7 Purchase flow

| Function | Preconditions | Mints | Split as | Rebuy threshold |
|---|---|---|---|---|
| `buyNFT(level, referal, vouchers)` | `1 <= level < regularTypes.length`; `referal` is in the tree (`NoReferal`); caller has no NFT (`UserActive`); level open, unlocked, in supply | new regular token | first purchase if the caller was not in the tree (every successful call in practice) | not applicable (limit is 0) |
| `upgradeRegular(level, vouchers)` | caller holds a regular NFT; active: `level > current`; expired: any other level; level open and in supply | no (same token, new level) | repeat purchase | skipped |
| `upgradeGift(level, vouchers)` | caller holds a gift; see above | new regular token, gift burned | repeat purchase | skipped |
| `reBuy(vouchers)` | caller holds a regular NFT of an open level | no | repeat purchase | while active, reverts `TooHighLimitToRebought` if `limit > NFT.limit × RebuyThreshold / 1000` |

Upgrades pay the full price of the new level, not the difference. The NFT step (`process*`, via `onlySelf`) runs before the payment. The mint's receiver callback therefore runs before any money is taken. Functions without the lock are reachable from that callback (`test/Marketing.ts` checks that the locked ones are not).

**Paying the price** (`LibPaymentLogic.paymentForToken`). The price is the level's current `price`.

- With a non-empty `vouchers` array, the vouchers are spent first, in order:
  - each must be owned by `msg.sender`, not expired (`VOUCHER_DECAY_TIME` = 365 days from mint) and not locked in a raffle;
  - a voucher worth more than the rest of the price is reduced; a smaller one is burned;
  - vouchers past the covered price are not touched;
  - the rest is taken from `balance` only.
- With no vouchers, `paymentCapability` takes the accumulative balance first:
  - covering `x` of the price costs `x × 1000 / (1000 − AccumulativeUseFee)` of the accumulative balance;
  - the use fee goes to `tokenReserveBalance`;
  - the rest comes from `balance`.
- If the funds are short, `paymentForToken` returns false and the facet reverts `NotEnoughBalance`.

**Split** (`LibMarketingLogic._processPurchase`, price `P`). *First* means the `…First` parameters, used by `buyNFT` for a new tree user.

1. Sponsor share `S = P × SponsorPercent[First] / 1000`, paid to `Tree.sponsor` of the buyer (`_sponsorDistribute`).
2. Matching: `M = S × MatchingPercent / 1000` for each of up to 3 sponsors above the sponsor (`_matchingDistribute`).
3. Tree: for levels 1..22, `P × Distribution[level − 1] / 1000` along the `up` chain (`_distributeTree`).
4. Company: `P × ToDevsPercent[First] / 1000` goes to `devBalance` (`Source.DEVPERCENT`).
5. Token Reserve: `P × TokenReservePercent[First] / 1000`, plus the `Fee` of every accrual paid in steps 1 to 3, goes to `tokenReserveBalance`.
6. The unpaid tree share goes to `devBalance` (`Source.DISTRIBUTION`): `P × TotalDistributePercent / 1000` minus what was paid and its fees.
7. Matching of unqualified uplines goes to `devBalance` (`Source.MATCHING`).
8. Everything else goes to `devBalance` (`Source.UNDISTRIBUTED`): `remainder = P − (company + Token Reserve + net paid + frozen + step 6 + step 7)`. It covers:
   - a lost or banned sponsor share;
   - Matching lost to a limit, or missing because fewer than 3 sponsors are above;
   - rounding;
   - `1000 −` the percent sum.

After the split, in this order:
- `earnedByRef` of the sponsor grows by `P`;
- a new term starts (`LibMembershipLogic.renew`);
- `ResolverStorage.daPrices[tokenId] = P`;
- TokenReserveV2 is notified: `newLimit` for a manual purchase, `markNewLimit` for an AutoBuy (DA cycle, covered in its own section);
- **`User.limit` is replaced by the level's `limit`**;
- pending freezes are released from the new limit (`_unfreeze`);
- the company and Token Reserve ledgers are credited;
- for a manual purchase, `lastAction` is set (`AccumulativeBalanceTimerStarted`).

`TokenBought(user, tokenId, level, autoBuys, autoBuy)` is emitted before the split.

`LibParametersLogic._checkParameters` runs after every DAO update. It requires:
- `Σ Distribution == TotalDistributePercent`;
- `TotalDistributePercent + SponsorPercent[First] + TokenReservePercent[First] + ToDevsPercent[First] + ⌈3 × SponsorPercent[First] × MatchingPercent / 1000⌉ <= 1000` for both sets. The matching term is rounded up: a purchase pays each of the three levels its share of the sponsor share, so a term rounded down would let a purchase pay out more than its price;
- each split of an expired accumulative balance sums to 1000.

The parameters live in `ParametersStorage.values[field][index]`. `applyParameterUpdates` (DAO) checks each value against `minParamValues` / `maxParamValues`. Live values: `ParametersFacet.getParameter`, `getParameterRange`. The table gives the values and ranges written by `LibParametersLogic.init`, `initDa` and `LibMembershipLogic.init`.

| Key (`LibTypes.ParameterField.*`) | Meaning | Init value | Range |
|---|---|---|---|
| `SponsorPercentFirst` / `SponsorPercent` | Sponsor share of the price, first / repeat purchase | 300 / 200 | 100–350 |
| `MatchingPercent` | Matching per level, of the sponsor share | 50 | fixed (range = value) |
| `MatchingThreshold[0..2]` | Minimum `earnedByRef` per Matching level | 0 / 1000e18 / 3000e18 | 0 / 1000–5000e18 / 3000–7000e18 |
| `Distribution[0..21]` | Tree share of level i+1 | 0,10,20,20,30,30,40×8,50,0×7 | per index; index 0 fixed at 0 |
| `TotalDistributePercent` | Sum of `Distribution` | 480 | 0–1000 |
| `ToDevsPercentFirst` / `ToDevsPercent` | Company share | 70 / 70 | 20–100 |
| `TokenReservePercentFirst` / `TokenReservePercent` | Token Reserve share | 0 / 100 | 0–300 / 100–300 |
| `Fee` | Fee on each accrual, to the Token Reserve; counts against the limit | 50 | 50–150 |
| `AccumulativePercent` | Accumulative share of a net accrual (regular NFT) | 200 | 150–300 |
| `AccumulativeUseFee` | Fee when the accumulative balance pays a price | 200 | 100–300 |
| `AccumulativeTransferFee` | Fee on `transferAccumulative`, on top | 200 | 100–300 |
| `AccumulativeDecayTime` | Idle time before the backend may take an accumulative balance | 120 days | 90–180 days |
| `AccumulativeClaimDistribute{Sponsor,Company,TokenReserve}` | Split of an expired accumulative balance (regular) | 300 / 0 / 700 | sum 1000 |
| `AccumulativeClaimDistributeGift{…}` | Same, gift or no NFT | 200 / 0 / 800 | sum 1000 |
| `ClaimFrozenSponsorPercent` | Sponsor share of an expired freeze | 300 | 0–300 |
| `RebuyThreshold` | Maximum limit left, of the level limit, for an active rebuy | 900 | 300–1000 |
| `GiftPrice` | Fee per gift transfer | 0 | 0–25e18 |
| `GiftHoldLimit` | Maximum gifts a recipient may hold | 100 | 1–400 |
| `BusinessSale` / `BusinessSaleFee` | Switch / fee of `sellBusiness` | 0 / 500e18 | 0–1 / 0–500e18 |
| `RegularTerm` / `GiftTerm` | NFT term, seconds | set by `UpgradeInit_Membership` | on chain id 56 only 1095 / 365 days, ranges 365–1825 days |

### 3.8 Accruals and the income limit

Every payment to a user goes through `LibMarketingLogic.distributeToUser(user, source, amount, deep, action, isDirect, autoBuy)`:

- Id 0 and banned users get nothing.
- If the NFT term has expired, the effective limit is 0. The stored `limit` is kept for the DA side.
- While the effective limit is below `amount`, AutoBuy is attempted (see AutoBuy).
- The gross payment is `min(amount, limit)`, and `fee = gross × Fee / 1000`. Of the net, `AccumulativePercent` (regular NFT) or the gift type's `accumulativePercent` goes to `accumulativeBalance`; the rest goes to `balance`. The event is `BalanceUpdated(user, source, acc, bal, fee, level, true, action)`.
- **The limit drops by the gross amount** (fee included).
- The part over the limit is reported with `LostProfit(user, lost, LIMIT)`, unless `isDirect` (sponsor payments). Where that money goes is decided by the caller.

`LostProfit` reports what the user missed, per user. It is not a transfer: the money itself goes to the company, the Token Reserve, a freeze, or up the tree.

The limit is credited only by regular purchases (replaced with `NFT.limit`) and gift activation (`GiftNFT.limit`). Besides marketing accruals, it is spent by FinPro (`FinProFacet`, active NFT and consent only) and by the DA side (`PaymentFacet.chargeSaleLimit`, `reduceLimit`, `ADMIN_ROLE`). The DA side does not check the term.

**Sponsor bonus** (`_sponsorDistribute`):
- banned sponsor: the whole share goes to the company, with no event;
- otherwise `distributeToUser(..., isDirect = true)`; the unpaid part is frozen (`Frozen`) on a first purchase or an AutoBuy;
- on any other purchase the unpaid part is lost (`LostProfit LIMIT`) and goes to the company.

**Matching** (`_matchingDistribute`) walks the `sponsor` chain above the sponsor:
- banned users are skipped, and the next one takes the level;
- at Matching level `k` (0..2), an upline qualifies if `earnedByRef >= MatchingThreshold[k]` and its NFT level is at least 4 (a literal in the code; type not checked);
- an unqualified upline's share goes to the company (`LostProfit MATCHING`);
- a qualified upline is paid through `distributeToUser`, and any shortfall is lost to the company;
- an expired upline is not skipped.

**Tree** (`_distributeTree`) walks the `up` chain until it reaches the root or level 22 has been handled:

| State of the upline at level L | Result | Next level |
|---|---|---|
| Banned | Skipped, no event | L (next upline takes it) |
| `Distribution[L−1] == 0` | Nothing paid | L+1 |
| Limit 0 or term expired, and no AutoBuy (AutoBuy tried only if depth ≥ L) | `LostProfit LIMIT` with the full share | **L (compression: the share moves up)** |
| Active with a limit, depth < L | `LostProfit DEEP`, share to the company | L+1 |
| Active with a limit, depth ≥ L | Paid up to the limit (AutoBuy possible inside), shortfall to the company | L+1 |

Depth is `earnLevelsOverride`, or else the NFT type's `earnLevels`. A user with a tiny non-zero limit is not compressed: it is paid what its limit allows and the level is used up.

### 3.9 Freezes

A sponsor bonus over the sponsor's limit, on a first purchase or an AutoBuy, is pushed to `freezes[sponsor]`: `{buyer, amount, deadline = now + FREEZE_TIME (72 h), autoBuy}`. The event is `Frozen(user, buyer, amount, deadline, index, autoBuy)`. Index 0 is a placeholder. `lastResolvedFreezes[id]` points to the last settled index.

- **Release** (`_unfreeze`): pays pending freezes in order from the current limit. At most `UNFREEZE_LIMIT` (5) whole freezes are paid per call; the last one may be paid in part, which lowers its `amount`.
  - It runs after every purchase of the frozen user (AutoBuy included), from the new limit.
  - The user can also call `tryUnfreeze`. It reverts `NoFreezes`, or `EmptyLimit` if the limit is 0 or the NFT is expired.
  - The released sum lowers the limit. It is paid with the `Fee` (to the Token Reserve) and the `AccumulativePercent` parameter, as `BalanceUpdated(..., UNFREEZE)` and `Unfrozen(user, buyer, amount, index, resolved, autoBuy)`.
  - Release does not check `deadline`.
- **Claim** (`ServiceFacet.claimFreezes(users, maxCounts)`, `SERVICE_ROLE`): for each user, claims up to `maxCounts[i]` freezes in order, stopping at the first one whose `deadline > now`. For a freeze of amount `A`:
  - `A × ClaimFrozenSponsorPercent / 1000` goes to the frozen user's sponsor through `distributeToUser` (`SPONSOR_FREEZE_CLAIMED`, AutoBuy possible);
  - the part over that sponsor's limit goes to the next sponsor up (one level only);
  - all the rest goes to `tokenReserveBalance`: `A − sponsor share`, the unpaid part and the fees.
  - The frozen user gets nothing. Events: `LostProfit(user, A, FROZEN)`, `FreezeClaimed(user, A, index)`.

### 3.10 AutoBuy

AutoBuy rebuys the user's current regular level at its current price. It is paid from the user's own funds, with no vouchers: accumulative balance first (with `AccumulativeUseFee`), then `balance`.

**Triggers:**
- Inside `distributeToUser`, while the effective limit is below the incoming amount and `autoBuys > 0`. This repeats until the limit suffices or the attempts or funds run out. It applies to the sponsor bonus, Matching, the tree, and the sponsor shares of claimed freezes and expired accumulative balances.
- In `_distributeTree`, for an upline with limit 0 or an expired NFT, but only if the upline's depth covers the level.
- `ServiceFacet.autoRenewExpired` (term renewal only, see below).

**Conditions** (`_tryAutoBuy`):
- not already inside an AutoBuy: the uplines of an AutoBuy are paid with `autoBuy = true`, which blocks nested AutoBuys and freezes their sponsor overflow instead;
- `autoBuys > 0`;
- the level is not disabled;
- for an active NFT, `autoBuyEnabled` (`toggleAutoBuy`, event `UserFlagSet(AUTO_BUY)`); for an expired NFT, the renewal flag (`setAutoRenew`) and the renewal consent (see Renewal by term below);
- the payment succeeds.

**Effect** (`_autoBuy`):
- `autoBuys--`;
- `_processPurchase` as a repeat purchase with `autoBuy = true`: reason `AUTO_BUY`, or `AUTO_RENEW` if expired;
- TokenReserveV2 gets `markNewLimit`;
- `lastAction` does not change.

Inside an accrual, the new limit (net of the freezes it released) is added to the limit the accrual had read before. That earlier value is 0 for an expired NFT, so an expired NFT's old limit is not carried over.

`autoBuys` is set to `NFT.autoBuys` by `buyNFT`, `upgradeRegular` and `upgradeGift`. `reBuy` leaves it unchanged. Gift holders have 0.

### 3.11 Accumulative balance

Each accrual credits a share of the net amount to `accumulativeBalance`. When the balance goes from 0 to a positive value, `lastAction` is set (`AccumulativeBalanceTimerStarted`). A manual purchase also sets `lastAction`.

The accumulative balance can be:
- spent on an NFT price (purchases without vouchers, and AutoBuy);
- moved to another account with `transferAccumulative`: signed, `AccumulativeTransferFee` charged on top and credited to the Token Reserve, sender must hold a regular NFT, `to` must not be the sender (`SelfTransfer`).

It is never withdrawn. Once `lastAction + AccumulativeDecayTime <= now`, `ServiceFacet.withdrawAccumulative(user)` (`SERVICE_ROLE`) takes the whole balance (`LostProfit ACCUMULATIVE`):
- the company share goes to `devBalance` (`Source.WITHDRAW`);
- the sponsor share goes to the sponsor through `distributeToUser`, and any overflow to the next sponsor up;
- the rest goes to `tokenReserveBalance`.

The regular or the gift split applies according to the NFT type.

### 3.12 NFT term (membership)

`LibMembershipStorage.expiresAt[id]` holds the term end. `isActive(id)` is `block.timestamp < expiryOf(id)`.

`LibMembershipLogic.renew` writes `now + RegularTerm` (`GiftTerm` for a gift activation) and emits `MembershipRenewed(userId, tokenId, level, typeNft, expiresAt, reason)`. It runs on:
- every regular purchase: buy, upgrade, gift upgrade, rebuy, AutoBuy, renewal;
- every gift activation.

The rest of the old term is dropped. A term of 0 reverts `NoMembershipTerm`. A DAO change of a term applies only to later renewals.

**Legacy dates.** `UpgradeInit_Membership` runs once (`MembershipAlreadyInitialized`) and sets `legacyRegularDeadline = init + 1095 days` and `legacyGiftDeadline = init + 365 days`. A user with `expiresAt == 0` uses the legacy date of its NFT type. This covers NFTs bought before the upgrade and the root. An account without an NFT has expiry 0 and is never active.

**An expired NFT:**
- earns nothing in marketing (effective limit 0) and is compressed in the tree;
- as a sponsor, has its first-purchase bonuses frozen; they are released by a renewal within 72 h, else claimed;
- cannot call `tryUnfreeze`;
- may rebuy at any limit left, move to any other regular level (lower ones included), or upgrade a gift to any level;
- keeps its account, tree place, balances and stored limit;
- can still withdraw, deposit and transfer.

Other modules read `isMembershipActive` / `getExpiry` (TokenReserveV2, FinLedger, FinCoreInvestV2). A manual purchase after expiry uses reason `AFTER_EXPIRY`.

**Renewal by term:**
- `setAutoRenew(bool enabled, uint256 maxPrice)` sets the user's flag. On, it also stores the renewal consent in `LibMembershipStorage.renewConsent`: `maxPrice`, the highest price the user agrees to pay (above 0, else `ZeroValue`; not checked against the current price), and the current NFT level and type, recorded for display only. Off, it deletes the consent. Event `AutoRenewSet(userId, enabled, level, typeNft, maxPrice)`; `UserFlag.AUTO_RENEW` is no longer emitted and stays in the enum for the numbering. `autoRenewPriceOf(userId)` reads the consent;
- a renewal runs only while the current level price of the NFT is at most `maxPrice` (`LibMembershipLogic.checkRenewPrice`), at any level: the consent survives an upgrade, another level bought after expiry and a DAO price change; it takes the current price;
- an accrual renews the NFT through AutoBuy (above), with the same price check and no skip event;
- `ServiceFacet.autoRenewExpired(userIds)` renews each user or emits `AutoRenewSkipped(userId, reason)`. The checks run in this order: `NO_NFT`, `BANNED`, `ACTIVE`, `DISABLED` (flag off), `GIFT`, `LEVEL_CLOSED`, `NO_ATTEMPTS`, `PRICE_NOT_CONFIRMED` (no consent price: `maxPrice` is 0), `PRICE_ABOVE_CONFIRMED`, `LOW_BALANCE`. A skipped user keeps the balance, AutoBuy attempts, term and limit; the batch does not revert.

Each renewal uses one AutoBuy attempt, runs the full split, and writes a full new limit.

### 3.13 Events the backend relies on

| Event | Emitted when |
|---|---|
| `UserCreated(user, userId)` | New id; re-emitted by `emitUserIds` |
| `UserPlaced(user, sponsor, up, isLeft)` | Tree placement |
| `TokenBought(user, tokenId, level, autoBuys, autoBuy)` | Any regular purchase, AutoBuy included |
| `BalanceUpdated(user, source, acc, bal, fee, level, isAdd, action)` | Any balance change. `level`: 0 sponsor, 1–3 Matching, 1–22 tree. `Action` tells the kind |
| `LostProfit(user, amount, reason)` | Missed share: `DEEP`, `LIMIT`, `FROZEN`, `ACCUMULATIVE`, `MATCHING`, `DA_LIMIT` |
| `Frozen`, `Unfrozen`, `FreezeClaimed` | Freeze lifecycle |
| `DevBalanceReplenishment(amount, source)`, `TokenReserveReplenishment(amount)` | Company / Token Reserve ledgers |
| `MembershipRenewed`, `AutoRenewSkipped`, `AutoRenewSet` | Term, renewal skips, renewal switch with the confirmed price |
| `UserFlagSet(userId, flag, value)` | `AUTO_BUY` and FinPro consent |
| `UserBanStatus`, `UserEarnLevelsChanged` | DAO account settings |
| `WalletAddressSwapped`, `BusinessSold` | The id moved to a new wallet |
| `GiftGranted`, `GiftActivated`, `AmbassadorGranted`, `AmbassadorRevoked` | Gift and Ambassador NFTs |
| `AccumulativeBalanceTimerStarted` | Start of the accumulative idle timer |
| `VoucherSpent` | A voucher used on a purchase (`PURCHASE`, `UPGRADE`, `GIFT_UPGRADE`, `REBUY`) |

### 3.14 Invariants and edge cases

- One account NFT per id (`owners[id]`). A regular NFT is never burned or taken from an account, and a gift leaves the registry only by `upgradeGift`. In production every tree node has an NFT, so `buyNFT` always runs as a first purchase and its `exists` branch is never taken.
- Uplines are read from storage at each step. A nested AutoBuy pays uplines of the auto-buyer only, never the auto-buyer itself, so the accrual's in-memory limit of the auto-buyer stays consistent.
- An upgrade keeps the token id (regular) or mints a new one (gift). `daPrices` is keyed by the token id.
- Freezes are settled strictly in index order, and their deadlines never decrease with the index.
- The root (id 1) has limit 0 and no own term. Bonuses frozen for it are claimed entirely to the Token Reserve, because its sponsor is 0.
- With the `init` parameters, tree level 1 (the direct `up`) has a 0% share. Because the 0% check comes before the limit check, the user at that position is consumed at level 1 and is never compressed.

## 4. Diamond payments, parameters, signatures, raffles and governance

This section covers how money moves inside the diamond, how the project parameters are stored and bounded, how backend signatures gate user actions, how Gift NFT and voucher raffles work, and how the DAO and the role registry control the diamond.

Conventions used below:

- The payment token is `ds.contracts.paymentToken` (USDT, 18 decimals on BSC). All shares and fees are per mille of `LibConstants.DENOMINATOR = 1000`.
- "Account" means a diamond user id (`uint64`) mapped to one wallet by `ms.identity.userToId` / `idToUser`. Id 0 means "no account"; a wallet without an account reads the record `users[0]`.
- `ms` is `LibMarketingStorage`, `ps` is `LibParametersStorage`, `rs` is `LibResolverStorage`, `ds` is `LibDiamond.DiamondStorage`.
- Roles are checked against `AdminContract` (`ds.contracts.adminContract.hasRole`) by the `onlyRole` modifier in `contracts/diamond/libraries/Modifiers.sol`. Other modifiers there: `onlyDAO` (`msg.sender == ds.contracts.dao`), `onlyHolder` (`msg.sender == ms.holder`), `onlyTokenReserve` (`msg.sender == ds.contracts.tokenReserve`, reverts with `OnlyDAO`), `onlySelf`, `notBanned` (reads `users[userToId[msg.sender]].isBanned`), `nonReentrant` (one lock flag in diamond storage shared by all facets) and `payFee`.

### 4.1 Internal ledgers and custody

The diamond holds all user USDT itself. Balances are internal ledger entries; a token transfer happens only when money enters or leaves the diamond.

| Ledger | Storage | Credited by | Leaves through |
|---|---|---|---|
| Main balance | `ms.users[id].balance` | `deposit`, `depositToUser`, `reduceLimit`, `chargeSaleLimit`, income credits (marketing) | `withdraw`, NFT and voucher purchases, `buyChecks`, `depositToFinPro`, `takePayment`, gift transfer fees, business sale fee |
| Accumulative balance | `ms.users[id].accumulativeBalance` | the accumulative share of income (marketing), `transferAccumulative` receipts | NFT purchases (with `AccumulativeUseFee`), `transferAccumulative`, `withdrawAccumulative` after expiry |
| Voucher value | `rs.vouchers[tokenId].value` | `buyVoucher`, `buyVouchers`, new raffle prizes | spending in NFT purchases, `burnVoucher` after expiry |
| Token Reserve balance | `ms.tokenReserveBalance` | fees and undistributed shares via `LibPaymentLogic.toTokenReserve`, `depositToTokenReserve` | `AdminFacet.claim(amount, true)` to the holder, `AdminFacet.trancheToNode` to the DA node |
| Dev (company) balance | `ms.devBalance` | dev shares via `LibPaymentLogic.toDevs` (`DevBalanceReplenishment` with a `Source`) | `AdminFacet.claim(amount, false)` to the holder |

The "Token Reserve balance" is a ledger of the diamond, not the `TokenReserve`/`TokenReserveV2` contract. There is no on-chain reconciliation between the diamond's USDT balance and the sum of these ledgers (plus frozen sponsor payments, which belong to the marketing section).

Native coin (BNB) never enters a ledger: the transaction fee is forwarded to the holder inside `payFee` (a fee the holder rejects stays on the contract, 4.2), and the raffle VRF price is forwarded to the VRF wrapper inside `commitRaffle`.

### 4.2 Transaction fee (`payFee`)

`payFee` requires `msg.value == ms.txFee` exactly (else `WrongValue`) and forwards the whole value to `ms.holder` with a low-level call before the function body runs. The result of the call is ignored: a holder that rejects the native coin does not block user actions, and the fee stays on the diamond. The holder takes the whole native balance of the diamond with `AdminFacet.withdrawNative(to)` to any non-zero address (`ZeroAddress`; nothing to send — `ZeroValue`; a rejecting `to` reverts). No other flow leaves native coin on the diamond, so there is no counter and no event. It is applied to `deposit`, `withdraw`, `transferAccumulative`, `buyVoucher`, `buyVouchers`, `buyChecks` (PaymentFacet); `activateGift`, `giftNFT`, `sendGiftBatch`, `transferVoucher` (ResolverFacet); `buyNFT`, `upgradeRegular`, `upgradeGift`, `reBuy` (MarketingFacet); `sellBusiness`, `toggleAutoBuy`, `tryUnfreeze`, `setAutoRenew` (AccountFacet); `depositToFinPro` (FinProFacet). Raffle calls and `payRequest` take no transaction fee.

- `AdminFacet.setTxFee(fee)` — `ADMIN_ROLE`; reverts `WrongTxFee` unless `ps.txFeeMin <= fee <= ps.txFeeMax`. Emits `TxFeeChanged`.
- `ParametersFacet.setTxFeeRanges(min, max)` — `onlyDAO`; writes both bounds with no further checks. Emits `TxFeeRangesChanged`.
- `DiamondInit` sets `ms.txFee` from its arguments and the bounds to 0.00003 and 0.005 native coin.

### 4.3 User balance operations

| Entry point | Modifiers | Signed struct | Effect |
|---|---|---|---|
| `PaymentFacet.deposit(amount, deadline, sig)` | `notBanned payFee` | `Deposit` | Creates an account id if missing (`createUser`, no tree placement), pulls `amount` from the caller, credits the main balance. `Deposit(user, amount, chainId string)`. |
| `PaymentFacet.withdraw(amount, deadline, sig)` | `notBanned payFee` | `Withdraw` | Requires `amount <= balance`; debits `amount`; transfers `amount - fee` to the caller; `fee = amount * WithdrawalFee / 1000` goes to the Token Reserve balance. `Withdraw(user, amount, fee)`. |
| `PaymentFacet.transferAccumulative(to, amount, deadline, sig)` | `notBanned payFee` | `TransferAccumulative` | `to` must have an account and must not be the sender (`SelfTransfer`); the sender must hold a regular NFT (a Gift NFT or no NFT reverts `AccessRestricted`). Sender pays `amount + fee` from its accumulative balance, `to` receives `amount` into its accumulative balance, `fee = amount * AccumulativeTransferFee / 1000` goes to the Token Reserve balance. No token transfer. |
| `PaymentFacet.buyVoucher(price)` / `buyVouchers(batches)` | `notBanned nonReentrant payFee` | none | See Vouchers. |
| `PaymentFacet.buyChecks(...)` | `notBanned nonReentrant payFee` | `ChecksPurchase` | See Tool checks. |
| `PaymentFacet.payRequest(...)` | `nonReentrant` | `RequestPayment` | See DAO request payments. |

**Paying an NFT price from balances** (`LibPaymentLogic.paymentForToken`, used by `buyNFT`, `upgradeRegular`, `upgradeGift`, `reBuy` and auto-buys):

- With a non-empty voucher list: vouchers are applied in the given order until the price is covered (see Vouchers); the rest comes from the main balance only. The accumulative balance is not used.
- Without vouchers (`paymentCapability`): the accumulative balance is used first. It covers at most `acc * (1000 - AccumulativeUseFee) / 1000`. If that covers the price, the debit from the accumulative balance is `price * 1000 / (1000 - AccumulativeUseFee)`; otherwise the whole accumulative balance is debited and the uncovered part comes from the main balance. The fee (`debit * AccumulativeUseFee / 1000`) goes to the Token Reserve balance.
- The purchase distribution then distributes the full NFT price. The USDT behind a voucher's value has been in the diamond since the voucher was bought.

**Accumulative balance timer.** `users[id].lastAction` is set when the accumulative balance goes from 0 to positive (`_updateBalance`, `transferAccumulative`) and on every purchase that is not an auto-buy (`AccumulativeBalanceTimerStarted`). `ServiceFacet.withdrawAccumulative(user)` (`SERVICE_ROLE`) clears the whole accumulative balance once `lastAction + AccumulativeDecayTime <= now`:

- a regular-NFT holder uses `AccumulativeClaimDistribute{Sponsor,Company,TokenReserve}`, anyone else (Gift NFT or none) the `...Gift...` triple;
- the company share goes to the dev balance;
- the sponsor share is paid to the sponsor through `LibMarketingLogic.distributeToUser` (limit, ban and NFT-term rules apply; the income `Fee` is kept); what the sponsor cannot take is offered once to the sponsor's sponsor;
- the rest, the kept fees and the Token Reserve share go to the Token Reserve balance. `LostProfit(user, balance, ACCUMULATIVE)` is emitted.

### 4.4 Privileged money paths

| Entry point | Caller | Flow |
|---|---|---|
| `AdminFacet.claim(amount, isTokenReserve)` | holder | Debits the Token Reserve balance (`true`) or the dev balance (`false`) and transfers `amount` USDT to `ms.holder`. |
| `AdminFacet.trancheToNode(amount)` | holder | Debits the Token Reserve balance and deposits `amount` into the DA node (`additionalContracts[DA_NODE_CONTRACT]`, `DepositTRv2`) with `forceApprove` + `deposit(amount, Source.TRANCHE)`. Reverts if the node is unset or `amount == 0`. `TokenReserveTranche`. |
| `AdminFacet.changeHolder(newHolder)` | holder | Replaces `ms.holder` in one step; reverts `ZeroAddress` for `0x0`. `AddressUpdated(HOLDER)`. |
| `AdminFacet.withdrawNative(to)` | holder | Sends the whole native balance of the diamond (fees the holder rejected) to `to`; `ZeroAddress`, `ZeroValue` when empty. |
| `ServiceFacet.depositToUser(user, amount, source)` | `SERVICE_ROLE` | Creates an account id if missing, pulls `amount` from the caller, credits the main balance. Called by `TokenReserveV2`, `TokenReserve` (v1 loans) and `utility/Depositer.sol`. |
| `PaymentFacet.reduceLimit(user, amount, deductFee, description)` | `ADMIN_ROLE` | `paid = min(amount, limit)`; the income limit loses `paid`; the main balance gets `paid - fee` (`fee = paid * Fee / 1000` if `deductFee`); `fee` goes to the Token Reserve balance; `paid` is pulled from the caller. The excess emits `LostProfit(DA_LIMIT)`. Returns 0 for an address without an account. Used by `TokenReserve` v1. |
| `PaymentFacet.chargeSaleLimit(userId, value, payout)` | `ADMIN_ROLE` | DA v2 sale: `cut = value * SaleLimitPercent / 1000`. If the limit covers `cut`, the whole `payout` is credited; otherwise `payout * limit / cut` is credited and the limit drops to 0. The credited part is pulled from the caller (`TokenReserveV2`). `SaleLimitCharged`. |
| `PaymentFacet.takePayment(user, amount, action)` | the registered TokenReserve | Debits the main balance and transfers `amount` USDT to the TokenReserve (`DA_PURCHASE`, `DA_BUDGET`, `REPAY`). |
| `PaymentFacet.depositToTokenReserve(amount)` | anyone | Pulls `amount` from the caller into the Token Reserve balance (used by `TokenReserve` v1 and `products/FinClaim.sol`). |
| `ServiceFacet.burnVoucher(tokenId)` | `SERVICE_ROLE` | See Vouchers. |

`DiamondInit` gives the TokenReserve it is initialised with an unlimited USDT allowance from the diamond. `UpgradeInit_DAv2` sets the old TokenReserve's allowance to 0 and gives `TokenReserveV2` none (it is paid through `takePayment`).

Token Reserve balance inflows, for orientation: `WithdrawalFee`, `AccumulativeTransferFee`, `AccumulativeUseFee`, `GiftPrice` of gift transfers, `BusinessSaleFee`, the income `Fee`, expired voucher values, the remainder of expired accumulative balances, purchase shares (`TokenReservePercent*`) and undistributed amounts, expired freezes, `depositToTokenReserve`. Dev balance inflows: `ToDevsPercent*`, the company share of expired accumulative balances, `FinProDepositFee`.

### 4.5 Vouchers

`contracts/Voucher.sol` is an ERC-721 whose `_update` is `onlyDiamond`: holders cannot transfer, approve-transfer or burn; only the diamond mints (`safeMint`, ids from 1), moves (`send`, a safe transfer from the current owner) and burns. The value and creation time live in the diamond: `rs.vouchers[tokenId] = Voucher(value, timestamp)`. Constants: `VOUCHER_DECAY_TIME = 365 days`, `VOUCHER_CUTOFF_PERIOD = 1 days`, `VOUCHER_MIN_VALUE = 5e18`.

- **Buying.** `buyVoucher(price)` requires `price >= VOUCHER_MIN_VALUE` and enough main balance, debits it (`BalanceUpdated` with `Action.VOUCHER`) and mints one voucher to the caller (`NewVoucher`). `buyVouchers(batches)` takes `{value, count}` kinds (each `count > 0`, each `value >= VOUCHER_MIN_VALUE`), debits the total once and mints in batch order. The USDT stays in the diamond and backs the voucher.
- **Spending** (`paymentForToken` with vouchers). Each voucher must be owned by the caller, not locked in a raffle and not expired (`timestamp + VOUCHER_DECAY_TIME >= now`). A voucher worth more than the price left is reduced (`reduceVoucherValue`: keeps its id and creation time; `VoucherValueReduced` and `VoucherSpent(remainder > 0)`). A voucher worth the price left or less is used up and burned (`useVoucher`: `VoucherSpent(remainder = 0)`). Vouchers past the covered price are not touched. The remainder after a partial spend may be below `VOUCHER_MIN_VALUE`; the minimum applies to new vouchers only. If the main balance cannot pay the rest, the purchase reverts `NotEnoughBalance`.
- **Transfer.** `ResolverFacet.transferVoucher(to, tokenId, deadline, sig)` — `notBanned payFee`, signed `TransferVoucher`; the caller must own it, it must not be locked, and it is refused (`TooLateForSending`) after `timestamp + VOUCHER_DECAY_TIME - VOUCHER_CUTOFF_PERIOD`.
- **Expiry and burn.** `burnVoucher` (`SERVICE_ROLE`) works only once `timestamp + VOUCHER_DECAY_TIME < now` (else `VoucherActive`). A voucher locked in a raffle may burn only when its place is returnable; the place becomes `BURNED` (`LibRaffleStorage.releaseBurnedVoucher`). The remaining value is added to the Token Reserve balance, `VoucherSpent(EXPIRED, owner, value, 0, 0)` is emitted, the token is burned and its record deleted. From the Token Reserve balance the holder can move it to the DA node with `trancheToNode` or to itself with `claim(amount, true)`.
- **`VoucherSpent(tokenId, action, owner, amount, remainder, level)`** is emitted for every spend and expiry, before the burn `Transfer` if any. `action` is `PURCHASE`, `UPGRADE`, `GIFT_UPGRADE`, `REBUY` or `EXPIRED`.

The voucher's own term is never extended: spending at exactly `timestamp + VOUCHER_DECAY_TIME` is allowed, burning becomes possible one second later.

### 4.6 Tool checks: `buyChecks`

`PaymentFacet.buyChecks(purchaseId, packageId, checks, amount, deadline, sig)` — `notBanned nonReentrant payFee`, signed `ChecksPurchase` (sender, purchase id, package id, number of checks, price, deadline). Packages and prices live off-chain; the contract trusts the signed values.

1. `amount > 0` and `checks > 0`; `purchaseId` not paid before (`ChecksPurchasePaid`); `LibAmlStorage.checker` set (`AmlCheckerNotSet`); the caller has an account and `balance >= amount`.
2. The recipient is read at purchase time from `ICheckerAML(checker).recipient()`.
3. `purchases[purchaseId] = true`, the main balance is debited by `amount`, and `amount` USDT is transferred to the recipient. No fee, no distribution.
4. `Payment(userId, CHECKS, purchaseId, packageId, amount, 0, checks, recipient)`; the backend credits the checks from this event.

`PaymentFacet.setAmlChecker(checker)` — `SECURED_ROLE`; 0 closes purchases. `contracts/utility/CheckerAML.sol` holds `recipient` and `paymentToken`, both set only by `SECURED_ROLE`, and offers `pay(amount)` for direct wallet payments to the recipient. The diamond always pays in its own payment token. Views: `amlChecker()`, `checksPurchasePaid(id)`.

### 4.7 DAO request payments: `payRequest`

`PaymentFacet.payRequest(requestId, userId, amount, deadline, sig)` — `nonReentrant` only: any wallet may pay, including the wallet of a banned account. Signed `RequestPayment(sender, requestId, userId, amount, deadline)`; the backend computes the amount (the parameters `RequestFeePercent` and `RequestFeeMin` are stored for it and not read by any contract).

Checks: `amount > 0`, `userId` exists, the DA node is set, `requestId` not paid before (`RequestAlreadyPaid`; checked after the signature, so a second valid signature for the same request from any payer also reverts). Flow: `paid[requestId] = true`; `amount` is pulled from the payer into the diamond and immediately deposited into the DA node with `Source.REQUEST_PAYMENT`. No balance changes, no refund. Event `Payment(userId, DAO_REQUEST, requestId, 0, amount, 0, 0, payer)`. View: `requestPaid(id)`.

### 4.8 Parameters

**Store.** `LibParametersStorage.values[ParameterField][index]` holds every DAO parameter; a single value sits at index 0, an array parameter at its element indexes. Each key has a DAO range in `minParamValues` / `maxParamValues` (declared as `uint256[2**32]` per field so that earlier `uint256[22]` arrays keep their slots). New parameters are appended to the `LibTypes.ParameterField` enum. `legacyParameters` is the pre-store struct, read once by `LibParametersLogic.migrate()` (which runs only while `MatchingPercent` has no range).

**Who sets what.**

| What | Entry point | Caller | Bounds |
|---|---|---|---|
| Any `ParameterField` key | `ParametersFacet.applyParameterUpdates(updates)` | `onlyDAO` | Each value within its range; a non-zero index with range `(0, 0)` reverts (not a key); then `_checkParameters`; `ParametersUpdated(updates)` |
| Regular NFT price, limit, autoBuys, farmingTime, miningTime, earnLevels | `changeNFT(level, updates)` | `onlyDAO` | `minNftValues`/`maxNftValues` per level |
| Regular level open/closed | `setDisabledStatus(level, flag)` | `onlyDAO` | none |
| Farming periods | `setFarmingPeriods(level, periods)` | `onlyDAO` | 1–2 periods, each 50–500, only for a level that has periods |
| Transaction fee bounds | `setTxFeeRanges(min, max)` | `onlyDAO` | none |
| New Gift NFT level with its ranges | `addGiftNFT(gift, ranges)` | `ADMIN_ROLE` | the caller supplies the price and limit ranges; supply range is unbounded |
| Gift price, limit, supply | `changeGiftNFT(level, updates)` | `ADMIN_ROLE` | price within range; limit has only a lower bound; supply unbounded |
| Ranges of `ParameterField` keys, NFT upper bounds | initializers run by a diamond cut (`DiamondInit`, `UpgradeInit_DAv2`, `UpgradeInit_Membership`, ...) | diamond owner | n/a |

`_checkParameters` enforces after every DAO update: each accumulative-claim triple sums to exactly 1000; `Distribution[0..21]` sums to `TotalDistributePercent`; for first and repeat purchases `TotalDistributePercent + SponsorPercent* + TokenReservePercent* + ToDevsPercent* + ceil(SponsorPercent* * MatchingPercent * 3 / 1000) <= 1000` (the matching term rounded up, 3.7). A key whose range is a single value (`MatchingPercent`, `MatchingThreshold[0]`, `Distribution[0]`, `AutoSellPeriods[*]` after `initDa`) cannot change.

**Keys, defaults and DAO ranges.** Defaults are those written by `DiamondInit` (`LibParametersLogic.init`), `UpgradeInit_DAv2` (`initDa`) and `UpgradeInit_Membership`. On an upgraded diamond the pre-existing values are copied by `migrate()` and only the DA v2 keys take these defaults. ‰ = per mille.

| # | Key | Meaning (reader) | Default | DAO range |
|---|---|---|---|---|
| 0 | `AccumulativeTransferFee` | fee on top of `transferAccumulative`, to Token Reserve | 200 ‰ | 100–300 |
| 1 | `AccumulativePercent` | share of a regular-NFT holder's income credited to the accumulative balance | 200 ‰ | 150–300 |
| 2 | `AccumulativeUseFee` | fee on the accumulative part of an NFT payment, to Token Reserve | 200 ‰ | 100–300 |
| 3, 4 | `SponsorPercentFirst`, `SponsorPercent` | sponsor share of a first / repeat purchase | 300, 200 ‰ | 100–350 |
| 5, 6 | `TokenReservePercentFirst`, `TokenReservePercent` | Token Reserve share of a purchase | 0, 100 ‰ | 0–300, 100–300 |
| 7, 8 | `ToDevsPercentFirst`, `ToDevsPercent` | dev share of a purchase | 70, 70 ‰ | 20–100 |
| 9 | `Fee` | kept from income credits and `reduceLimit(deductFee)`, to Token Reserve | 50 ‰ | 50–150 |
| 10 | `LoanFee` | DA loan fee (`TokenReserveV2`, `TokenReserve` v1) | 150 ‰ | 50–250 |
| 11 | `WithdrawalFee` | kept from `withdraw`, to Token Reserve | 0 | 0–50 |
| 12 | `GiftPrice` | USDT per gift sent by `giftNFT` / `sendGiftBatch`, to Token Reserve | 0 | 0–25 USDT |
| 13 | `ClaimFrozenSponsorPercent` | sponsor share of an expired freeze | 300 ‰ | 0–300 |
| 14 | `BusinessSaleFee` | USDT fee of `sellBusiness`, to Token Reserve | 500 USDT | 0–500 USDT |
| 15 | `AccumulativeDecayTime` | accumulative balance expiry after `lastAction` | 120 days | 90–180 days |
| 16 | `DecayTimeNFTM` | stored only, not read by any contract | 72 h | 24–96 h |
| 17 | `TotalDistributePercent` | sum of the tree shares | 480 ‰ | 0–1000 |
| 18 | `GiftHoldLimit` | a wallet holding this many Gift NFTs cannot receive another by transfer, raffle claim or wallet change | 100 | 1–400 |
| 19 | `BusinessSale` | `sellBusiness` enabled (0/1) | 0 | 0–1 |
| 20 | `MatchingThreshold[0..2]` | matching bonus thresholds | 0; 1,000; 3,000 USDT | fixed 0; 1,000–5,000; 3,000–7,000 USDT |
| 21–23 | `AccumulativeClaimDistribute{Sponsor,Company,TokenReserve}` | expired accumulative split, regular NFT | 300, 0, 700 ‰ | 0–300, 0–300, 500–1000 |
| 24–26 | `AccumulativeClaimDistributeGift{Sponsor,Company,TokenReserve}` | same, Gift NFT or none | 200, 0, 800 ‰ | 0–300, 0–300, 500–1000 |
| 27 | `Distribution[0..21]` | tree share per level | 0,10,20,20,30,30, 40×8, 50, 0×7 ‰ | [0], 10–20, 20–30 ×2, 30–40 ×2, 40–50 ×3, 30–50 ×6, 0–25 ×7 |
| 28 | `AutoSellPeriods[0..3]` | v1 auto-sale periods (`TokenReserve` v1) | 120, 90, 90, 65 days | fixed by `initDa` |
| 29 | `RebuyThreshold` | a manual purchase of the same level with an active NFT needs the limit left at or below this share of the level limit | 900 ‰ | 300–1000 |
| 30 | `SaleLimitPercent` | income-limit cut of a DA v2 sale (`chargeSaleLimit`) | 100 ‰ | 100–500 |
| 31 | `LoanLtv` | DA loan-to-value (`TokenReserveV2`) | 800 ‰ | 700–800 |
| 32 | `AutoSellPercents[0..2]` | DA auto-sale stages (`TokenReserveV2`) | 250, 400, 500 ‰ | 250–400, 400–600, 500–700 |
| 33 | `ClaimDeadline` | DA claim deadline (`TokenReserveV2`) | 120 days | 120–365 days |
| 34, 35 | `ManualMinLevel`, `AutoMinLevel` | minimum NFT level for DA manual / auto purchase (`TokenReserveV2`) | 3, 4 | 1–10 |
| 36 | `MatchingPercent` | matching bonus share | 50 ‰ | fixed |
| 37 | `BuyFee` | DA purchase fee (`TokenReserveV2`) | 100 ‰ | 100–200 |
| 38 | `SellFee` | DA manual sale fee (`TokenReserveV2`) | 150 ‰ | 100–200 |
| 39 | `AutoSellFee` | DA auto-sale fee (`TokenReserveV2`) | 200 ‰ | 200–250 |
| 40, 41 | `RequestFeePercent`, `RequestFeeMin` | DAO request price inputs, read off-chain only | 50 ‰; 10 USDT | 10–200; 5–1000 USDT |
| 42, 43 | `RegularTerm`, `GiftTerm` | NFT term from a purchase / gift activation | 1095 / 365 days (forced on chain id 56) | 365–1825 days |
| 44 | `FinProDepositFee` | kept from `depositToFinPro`, to the dev balance | 0 | 0–50 |

`TokenReserveV2` reads its parameters through `ParametersFacet.getParameter(field, index)`, so a DAO change applies to every later DA operation. Other getters: `getParameterRange`, `getParameters` (legacy struct shape), `getDaParameters`, `getFee`, `getLoanFee`, `distribution`, `matchingThresholds`, `accumulativeClaimDistribute[Gift]`, `autoSellPeriods`.

### 4.9 Backend signatures

`contracts/diamond/libraries/LibSignatureLogic.sol` verifies one-time EIP-712 signatures from a backend key.

- **Domain.** `DiamondInit` stores `domainSeparator = keccak256(EIP712Domain(name "Marketing", version from the init arguments, block.chainid, diamond address))`. It is not recomputed later.
- **Digest.** `keccak256(0x1901 ‖ domainSeparator ‖ structHash)`; each entry point builds `structHash = keccak256(abi.encode(TYPEHASH, msg.sender, ...fields, deadline))`. Arrays are encoded per EIP-712 (hash of the concatenated element hashes).
- **`verify(structHash, deadline, signature)`**, while `ds.signatureVerify` is true: reverts `DeadlineExpired` if `block.timestamp > deadline` (the deadline second itself is valid); reverts `SignatureReplay` if `ds._usedHashes[digest]` is set, otherwise sets it; recovers the signer with OpenZeppelin `ECDSA.recover` (65-byte, low-s) and reverts `WrongSignature` unless it holds `SIGNER_ROLE` in `AdminContract` at that moment.
- **Replay protection** is the spent-digest set, not a nonce: the same operation with the same fields needs a new deadline. Every struct contains `sender = msg.sender`, so a signature is usable only by the wallet it was issued for. The used-hash key is the digest, so signature malleability does not create a second use.

| Primary type (fields after `address sender`) | Entry point |
|---|---|
| `Deposit(uint256 amount, uint256 deadline)` | `PaymentFacet.deposit` |
| `Withdraw(uint256 amount, uint256 deadline)` | `PaymentFacet.withdraw` |
| `TransferAccumulative(address to, uint256 amount, uint256 deadline)` | `PaymentFacet.transferAccumulative` |
| `ChecksPurchase(uint256 purchaseId, uint256 packageId, uint256 checks, uint256 amount, uint256 deadline)` | `PaymentFacet.buyChecks` |
| `RequestPayment(uint256 requestId, uint64 userId, uint256 amount, uint256 deadline)` | `PaymentFacet.payRequest` |
| `TransferVoucher(address to, uint256 tokenId, uint256 deadline)` | `ResolverFacet.transferVoucher` |
| `GiftNFT(address to, uint256 tokenId, uint256 deadline)` | `ResolverFacet.giftNFT` |
| `GiftBatch(GiftTransfer[] gifts, uint256 deadline)`, `GiftTransfer(address to, uint256[] tokenIds)` | `ResolverFacet.sendGiftBatch` |
| `SellBusiness(address newOwner, uint256 deadline)` | `AccountFacet.sellBusiness` |
| `FinProDeposit(uint32 productId, uint256 positionId, uint256 amount, address sponsor, uint256 deadline)` | `FinProFacet.depositToFinPro` |
| `RaffleCreate(uint8 prizeType, PrizeInput[] prizes, uint64 entryDeadline, bytes32 rulesHash, uint256 deadline)`, `PrizeInput(uint256 tokenId, uint256 voucherValue)` | `RaffleFacet.createRaffle` |
| `RaffleClaim(uint256 raffleId, uint256 place, uint256 deadline)` | `RaffleFacet.claimRafflePrize` |

**Switch.** `DaoFacet.signatureVerifyStatus(bool)` (`onlyDAO`) sets `ds.signatureVerify` and emits `SignatureVerificationStatus`; `DiamondInit` starts it on; `ViewFacet.getSignatureVerifyStatus()` reads it. While it is off, `verify` returns immediately: no signer, deadline or replay check, and no digest is recorded. Every entry point in the table then runs on caller-supplied values alone: deposits and withdrawals of any amount, `payRequest` and `buyChecks` with an amount and package the caller chooses (the "paid once" maps still apply), raffles with any prizes and entry deadline, and raffle claims gated only by the Merkle proof and the claim window.

### 4.10 Gift batches

`ResolverFacet.sendGiftBatch(gifts, deadline, sig)` — `notBanned nonReentrant payFee`, one `GiftBatch` signature over the caller, the list of `{to, tokenIds[]}` and the deadline. Each entry needs at least one token id. `GiftPrice × total count` is debited from the main balance upfront and added to the Token Reserve balance (`Action.GIFT`). Then, per gift: the caller owns it, it is not activated, it is not locked in a raffle, and `balanceOf(to) < GiftHoldLimit` (earlier gifts of the same batch count); `GiftNFT.sendGift` moves it. Any failure reverts the whole batch; txFee is paid once. `giftNFT` is the single-gift form with the same checks. `GiftNFT._update` is `onlyDiamond`, so gifts move only through these paths, raffles and wallet changes.

### 4.11 Raffles of Gift NFTs and vouchers

Files: `contracts/diamond/facets/RaffleFacet.sol`, `contracts/diamond/libraries/LibRaffleLogic.sol`, `contracts/diamond/storage/LibRaffleStorage.sol` (own slot `diamond.standard.raffle.storage`), `contracts/interfaces/IVRFV2PlusWrapper.sol` (Chainlink VRF v2.5 wrapper, direct funding in native coin). No txFee and no `GiftPrice` are charged. Prizes stay at the creator's address and are locked until claimed, returned or burned.

**Configuration** (`setRaffleConfig`, `SECURED_ROLE`): `vrfWrapper`, `callbackGasLimit`, `requestConfirmations`, `claimPeriod` (must be within `RAFFLE_CLAIM_PERIOD_MIN..MAX` = 7–14 days), `commitGrace`, `vrfTimeout`, `maxPrizes` (per campaign, at most `RAFFLE_MAX_PRIZES` = 100: creating a raffle of 100 new vouchers takes about 12.6 million gas against the BSC transaction cap of 16,777,216), `maxActive` (campaigns in progress per creator). All must be non-zero. The wrapper may change only while `pendingRequests == 0`. `claimPeriod`, `commitGrace` and `vrfTimeout` are copied into each raffle at creation; later config changes do not affect it.

**Time model.** Raffle periods use effective time `effectiveNow = (paused ? pausedAt : now) - pausedTotal`. `pauseRaffles` / `unpauseRaffles` (`RAFFLE_ADMIN_ROLE`) stop every raffle action except the VRF callback, and paused time does not count toward `commitGrace`, `vrfTimeout` or the claim period. The entry deadline (checked in real time) and voucher expiry are not shifted by pauses.

**Lifecycle.**

1. **Create** — `createRaffle(args, deadline, sig)`: `notBanned nonReentrant`, not paused, signed `RaffleCreate` (caller, prize type, prizes in place order, entry deadline, rules hash). The caller must have an account; `0 < prizes <= maxPrizes`; the creator has fewer than `maxActive` campaigns in progress; `entryDeadline > now`. Gift prize: an existing, not activated Gift NFT of the caller, not locked elsewhere. Voucher prize: an existing voucher of the caller (`voucherValue` must be 0), or a new voucher (`tokenId` 0, `voucherValue >= VOUCHER_MIN_VALUE`) minted to the caller and paid from its main balance at the end of the call. Every voucher must stay valid until `entryDeadline + commitGrace + vrfTimeout + claimPeriod + RAFFLE_VOUCHER_MARGIN` (30 days), else `VoucherTooShort`. Locks: `giftLock[id]` / `voucherLock[id] = raffleId << 16 | place`. Status `OPEN`. Events `RaffleCreated`, `RafflePrize(LOCKED)` per place. `rulesHash` is stored and signed; the contract does not interpret it.
2. **Commit** — `commitRaffle(raffleId, root, participants, listURI)`: `RAFFLE_SERVICE_ROLE`, payable, not paused; status `OPEN`; `now >= entryDeadline` and effective time within `commitGrace` after it. With 0 participants the raffle is cancelled (`NO_PARTICIPANTS`). Otherwise it stores the Merkle `root` of `(raffleId, index, account)` leaves and the count, sets `COMMITTED`, asks the wrapper for `calculateRequestPriceNative(callbackGasLimit, 1)`, pays exactly that price with `requestRandomWordsInNative(..., numWords = 1, ExtraArgsV1{nativePayment: true})`, and refunds any excess `msg.value` to the caller.
3. **Randomness** — `rawFulfillRandomWords(requestId, words)`: only `config.vrfWrapper` (else `OnlyVRFWrapper`); never reverts after that check. Unknown request ids are ignored. An answer without a number removes the request and leaves the raffle `COMMITTED` until it is cancelled after `vrfTimeout`. If the answer arrives after `committedEff + vrfTimeout` (effective time) the raffle is cancelled (`VRF_TIMEOUT`). Otherwise `seed = words[0]`, `seededEff = effectiveNow`, status `DRAWN`, `openPlaces = min(places, participants)`.
4. **Cancel** — `cancelRaffle(raffleId)`: anyone, not paused; `OPEN` after `commitGrace` (`COMMIT_TIMEOUT`) or `COMMITTED` after `vrfTimeout` (`VRF_TIMEOUT`; the request is forgotten unless an answer without a number already removed it, a late answer is ignored). There is no second VRF request. In a cancelled raffle every place is returnable.
5. **Draw** — `drawRaffle(raffleId, maxSteps)`: anyone, optional; writes first winners in batches (`RaffleWinner(SELECTED)`). `claim` and `replace` draw what they need themselves.
6. **Claim** — `claimRafflePrize(raffleId, place, index, proof, deadline, sig)`: `notBanned nonReentrant`, not paused; status `DRAWN`; `1 <= place <= min(places, participants)`; place `PENDING`; `holder == index + 1`; the holder's window not over; `MerkleProof.verifyCalldata(proof, root, keccak256(bytes.concat(keccak256(abi.encode(raffleId, index, msg.sender)))))`; signed `RaffleClaim(sender, raffleId, place, deadline)` (the backend's statement that the raffle conditions are met). The place becomes `CLAIMED`; a Gift NFT moves only if the winner holds fewer than `GiftHoldLimit` gifts (otherwise the call reverts and the place stays open until the window ends); a voucher moves with its current value and its original creation date. `RafflePrizeClaimed(..., hasAccount)`; the winner does not need an account.
7. **Replace** — `replaceRaffleWinner(raffleId, place, reason)`: not paused, status `DRAWN`. `EXPIRED`: anyone, only after the holder's window is over. `CONDITIONS`: `RAFFLE_SERVICE_ROLE` only, any time (a refusal of the conditions). Places must be replaced in the order they were freed: a call reverts `RaffleReplaceOrder(q)` while another pending place `q` with an earlier window start (or the same start and a lower number) has an expired window. The new holder is the next pick `k = firstWinners + backups`. If no participant is left, or for a voucher if `now + claimPeriod` exceeds `voucherCreated + VOUCHER_DECAY_TIME - RAFFLE_VOUCHER_MARGIN`, the place becomes `RETURNABLE`. Event `RaffleWinner(EXPIRED | CONDITIONS, place, oldIndex, newIndex)`, with `newIndex = type(uint256).max` when returnable.
8. **Return** — `reclaimRafflePrizes(raffleId, places)`: `nonReentrant`, not paused; only the creator account's current wallet (`idToUser[creator]`). Each place must be returnable: status `RETURNABLE`, or `PENDING` in a `CANCELLED` raffle, or `PENDING` with `place > participants` in a `DRAWN` raffle. The lock is removed; if the creator changed wallet, the prize is moved to the current wallet (a Gift NFT only within `GiftHoldLimit`). `RafflePrize(RETURNED)`.

A holder's window is `[windowStart, windowStart + claimPeriod)` in effective time, where `windowStart` is `seededEff` for a first winner or the effective time of the last replacement. For a voucher the window also ends (in real time) at `voucherCreated + VOUCHER_DECAY_TIME - RAFFLE_VOUCHER_MARGIN`. When the last open place is claimed or becomes returnable, the campaign stops counting against `maxActive` (`RaffleEnded(CLOSED)`); cancellations emit `RaffleEnded` with their reason.

**Prize locking.** A locked Gift NFT cannot be sent (`giftNFT`, `sendGiftBatch`), activated (`activateGift`) or locked again (`PrizeReserved`). A locked voucher cannot be spent, transferred or locked again; it can be burned after expiry only when its place is returnable (the place becomes `BURNED`, value to the Token Reserve balance). `getPrizeLock(prizeType, tokenId)` returns `(raffleId, place)`.

**Randomness to winners.** One random word per raffle drives a lazy Fisher–Yates shuffle of participant indexes `0..n-1` (`_pick`): for pick `k`, `j = k + uint256(keccak256(abi.encode(seed, k))) % (n - k)`; the pick is `a[j]`, then `a[j] = a[k]`, where `a[x] = x` until written (`perm` stores value + 1). Places `1..min(N, n)` take picks `0..min(N, n)-1`; backups take the following picks in replacement order. Every pick is a distinct participant, and anyone can recompute the queue from the public seed, which is why replacements are ordered. If `n < N`, every participant wins and places `n+1..N` are returnable at once. The off-chain reference is `scripts/raffle/raffleMath.ts` (OpenZeppelin `StandardMerkleTree` leaves and the pick formula); `test/fixtures/giftRaffleVector.json` gives a full vector (7 participants, 3 places, seed, root, proofs, picks `[1, 6, 5, 4, 0, 3, 2]`, replacements, and a 3-participants/5-places case), checked against the contract in `test/GiftRaffle.ts`.

| Raffle entry point | Caller | While paused |
|---|---|---|
| `createRaffle` | account holder, `notBanned`, backend signature | reverts |
| `commitRaffle` | `RAFFLE_SERVICE_ROLE` | reverts |
| `rawFulfillRandomWords` | `config.vrfWrapper` | runs |
| `cancelRaffle`, `drawRaffle` | anyone | reverts |
| `claimRafflePrize` | winner wallet in the list, `notBanned`, backend signature | reverts |
| `replaceRaffleWinner` | anyone (`EXPIRED`), `RAFFLE_SERVICE_ROLE` (`CONDITIONS`) | reverts |
| `reclaimRafflePrizes` | creator's current wallet | reverts |
| `pauseRaffles`, `unpauseRaffles` | `RAFFLE_ADMIN_ROLE` | n/a |
| `setRaffleConfig` | `SECURED_ROLE` | allowed |

### 4.12 Governance and the role registry

**`contracts/AdminContract.sol`** is the role registry for the diamond and for the other contracts (`DAO`, `GovToken`, `DepositTR`, `CheckerAML`, the TokenReserves, the FinPro products). It is OpenZeppelin `AccessControlEnumerable`. The deployer gets `DEFAULT_ADMIN_ROLE`. `ADMIN_ROLE`, `SERVICE_ROLE`, `SIGNER_ROLE` and `MINTER_ROLE` are administered by `SECURED_ROLE`; every other role (including `SECURED_ROLE`, `RAFFLE_SERVICE_ROLE`, `RAFFLE_ADMIN_ROLE`) by `DEFAULT_ADMIN_ROLE`. Role admins cannot be changed later.

**`contracts/GovToken.sol`** is an `ERC20Votes` token with a timestamp clock (`CLOCK_MODE = "mode=timestamp"`) and 6 decimals. The whole supply is minted to the deployer in the constructor; there is no mint or burn function. A transfer reverts `SenderNotAllowed` unless `from` is in `allowedSender` (set by `ADMIN_ROLE` through `setAllowedSender`) or `msg.sender` is the DAO. Every receiver is self-delegated on each transfer; `delegate` and `delegateBySig` revert. `forceTokenTransfer(from, to, amount)` is callable only by the DAO address registered in the diamond.

**`contracts/DAO.sol`** is an OpenZeppelin 5.3 `Governor` with `GovernorSettings`, `GovernorVotes` (GovToken) and `GovernorCountingSimple`, executing through itself (no timelock).

- Proposals: `propose` (standard threshold check) also records `lastProposalTime`.
- Quorum: half of the GovToken supply at the snapshot, counted on `for + abstain`. Success: `for > against`.
- Early success: while a proposal is `Active`, `state` returns `Succeeded` once `for * 2 > total supply at the snapshot` (`canExecuteEarly`).
- Voting: `_castVote` accepts votes in `Active` or `Succeeded` state up to `proposalDeadline` (`ProposalExpired` after it) and records `lastActivity[voter]`.
- Execution: `execute` is restricted to `SERVICE_ROLE` in `AdminContract`, so a succeeded proposal runs only when the backend executes it.
- `onlyGovernance` actions (callable only by the DAO itself through an executed proposal): `upgradeProxy` / `upgradeProxyAndCall` through a `ProxyAdmin` the DAO owns; `diamondCut(diamond, cut, init, data)`, which works only if the DAO is the diamond owner (`LibDiamond.enforceIsContractOwner`); the `GovernorSettings` setters; `relay`.
- `claimInactive(user, recipient)`: `SECURED_ROLE`; moves the user's whole GovToken balance to `recipient` when at least `VOTES_GRACE_PERIOD` (7 days) and at most `VOTES_DECAY_TIME` (31 days) have passed since the last proposal and the user has not voted for `VOTES_DECAY_TIME`.

**What the DAO controls in the diamond** (`onlyDAO`, `msg.sender == ds.contracts.dao`):

- `DaoFacet.setDAO` — replaces the DAO address; reverts `ZeroAddress` for `0x0`.
- `DaoFacet.setBanStatus` — accounts only; a ban blocks every `notBanned` entry point and every user action of TokenReserveV2.
- `DaoFacet.setUserEarnLevels` — personal tree depth 0–22.
- `DaoFacet.changeWallet` — moves an account, its NFT and its TokenReserve wallet to a new address.
- `DaoFacet.signatureVerifyStatus` — the signature switch.
- `ParametersFacet.applyParameterUpdates`, `changeNFT`, `setDisabledStatus`, `setFarmingPeriods`, `setTxFeeRanges`.

These are called as proposal actions targeting the diamond.

**`contracts/DepositTR.sol`** is the DA v1 node. `depositUSDT(amount)` is open to anyone (`TokenReserve` v1 sends sale proceeds above a user's limit here). `deposit(percent)` (`SERVICE_ROLE`; `percent` 100–1000 ‰ of its USDT balance; at most once per `interval`) approves and calls `deposit(uint256)` on the diamond's current `contracts.tokenReserve`. `setInterval` (`ADMIN_ROLE`) accepts 1–10 days. The DA v2 node `DepositTRv2` instead accepts `deposit(amount, Source)` from one fixed caller per source; from the diamond these are `TRANCHE` and `REQUEST_PAYMENT`.

`contracts/utility/SanctionsList.sol` is a mock list that anyone may edit; the diamond does not read it (only the `SANCTIONS_CONTRACT` key name remains in `LibConstants`).

## 5. DA v2: the DA token pool (TokenReserveV2) and the node (DepositTRv2)

This section covers the DA token and everything around it: the pool contract `TokenReserveV2` (which is also the DA
ERC20), its external libraries and its reader, the node `DepositTRv2`, and the diamond functions on either side of
the interface. All amounts are 18-decimal wei (USDT on BSC has 18 decimals; the code assumes it, for example
`MIN_COLLATERAL = 100e18`). Fees and percents are per mille (`PERMILLE = 1000`) unless stated otherwise.

### 5.1 What DA is

- `TokenReserveV2` is an `ERC20Upgradeable` named "Deflationary Assets", symbol "DA", 18 decimals.
- DA are **not transferable**: `transfer` and `transferFrom` always revert with `NonTransferable`. `approve` is
  inherited and works, but nothing uses allowances. Balances change only through the pool's internal `_mint`, `_burn`
  and `_transfer` (loan collateral in and out, `changeWallet`).
- DA are **bought for USDT** from the user's balance in the diamond, within a per-user purchase limit derived from the
  user's NFT (5.5). There is no other issue of DA.
- DA leave circulation by **sale** (manual or the forced auto sale of a batch) and by the **burn of collateral** of
  unpaid loans. Every sale and burn reduces the pool's DA count; sale fees stay in the pool.
- **Cap:** `LibDaStorage.MAX_MINTED = 21_000_000e18` DA minted over all time (`minted`, never decreases).
- **Price:** `price() = liquidity * 1e18 / supply`, in USDT per DA. It starts at 1 (the initializer's
  `predeposit` USDT against the same number of DA minted to the pool itself) and, by construction, never goes down
  (5.14).
- A user is identified by the diamond's `userId` (`uint64`), not by address. All DA state (limit, budget, batches,
  loans) is keyed by `userId`; only free DA live on the user's current wallet address.

### 5.2 Contract layout

| Item | File | Kind |
|---|---|---|
| `TokenReserveV2` | `contracts/TokenReserveV2.sol` | Implementation behind an OpenZeppelin `TransparentUpgradeableProxy`; DA ERC20; all state-changing logic entry points; every call to the diamond, USDT, the node and the holder |
| `TokenReserveV2Reader` | `contracts/TokenReserveV2Reader.sol` | View-only contract reached through the pool's `fallback` by DELEGATECALL |
| `LibDaStorage` | `contracts/tokenreserve/LibDaStorage.sol` | Internal: the ERC-7201 storage struct, constants, timing getters |
| `LibDaLimit` | `contracts/tokenreserve/LibDaLimit.sol` | Internal: cycle start, first purchase, limit opened by a day, daily step |
| `LibDaSettlement` | `contracts/tokenreserve/LibDaSettlement.sol` | Internal: a user's share of processed slot days (`pending`, `settle`) |
| `LibDaSubscription` | `contracts/tokenreserve/LibDaSubscription.sol` | External library: slot processing (`process`), `prepare`, `release`, `place`, `takePromo`, `availability`, `pending` |
| `LibDaBatch` | `contracts/tokenreserve/LibDaBatch.sol` | External library: auto sale stages (`run`), `sell`, `loan`, `repay`, `checkTiming`; internal `open`, `closed`, `add` |
| `DepositTRv2` | `contracts/DepositTRv2.sol` | The node, behind its own `TransparentUpgradeableProxy` |
| Interfaces | `contracts/interfaces/ITokenReserveV2.sol`, `contracts/interfaces/IDepositTRv2.sol` | `ITokenReserveV2` declares every error and event of the pool and its libraries, so one ABI decodes them all |

**Storage.** All pool state is one struct, `LibDaStorage.TokenReserveV2Storage`, at the ERC-7201 slot of
`"rwa.storage.TokenReserveV2"` (`0xa8d8…f600`, hard-coded as `SLOT`). ERC20 balances stay in OpenZeppelin's own
namespaced slot. Fields and nested structs (`User`, `Batch`, `Slot`, `Promo`, `Timing`) are append-only. Because the
struct is declared in a library, the OpenZeppelin upgrades plugin does not validate it; the repository checks it with
`scripts/upgrades/checkStorageLayout.ts` (probe in `contracts/diamond/StorageLayoutProbe.sol`, baselines in
`storage-layout/TokenReserveV2Storage.json` and `storage-layout/nested/LibDaStorage.*.json`). `DepositTRv2` keeps
`NodeStorage` at the ERC-7201 slot of `"rwa.storage.DepositTRv2"` (`0xe4b6…6d00`), declared inside the contract.

**Libraries.** `LibDaSubscription` and `LibDaBatch` are linked external libraries; their functions run by
DELEGATECALL on the pool's storage (a direct CALL to a state-changing library function reverts by the compiler's
guard). By design the libraries make no external calls and never read `block.timestamp`: the pool passes the time
and the DAO fees as arguments, and applies what they return (for example `LibDaBatch.run` returns an `Outcome` with
DA to mint, DA to burn from the user, collateral to burn from the pool, a payout and an amount for the node).

**Reader.** `TokenReserveV2` stores the reader address as an `immutable` (`reader`, set in the constructor, no
setter). Any selector the pool does not have goes to `fallback()`, which DELEGATECALLs `reader` with the calldata and
returns or reverts with its result; `fallback` is not payable. The reader has only `view` functions and no own state
variables, so nothing reached through the fallback can write. Reader functions: `supply`, `minted`, `held`,
`reserved`, `debt`, `buyOpen`, `autobuyOpen`, `loansOpen`, `multiplier`, `maxCatchUpDays`, `timing`, `contracts`,
`slots`, `delta`, `promosOf`, `batchCount`, `batchOf`, `loanAfter`, `limitPending`, `userView`. The pool itself keeps
`price`, `liquidity`, `availableOf`, `unclaimedOf` (the last two read the diamond) and the ERC20 views.

**Upgrade set.** The implementation, its two linked libraries and the reader form one set: a change in any of them
means a new implementation deployment and a proxy upgrade by the owner of the `ProxyAdmin` (see 7.2). Both
constructors call `_disableInitializers()`.

**Virtual hooks.** Every touch point with the outside world in `TokenReserveV2` is a `virtual` internal function:
`_now`, `_userIdOf`, `_userOf`, `_accountOf`, `_nft`, `_expiry`, `_limitFor`, `_param`, `_takeBalance`, `_toBalance`,
`_salePayout`, `_toNode`, `_payFee`. The test harness `contracts/test/TokenReserveV2Harness.sol` overrides them to
replay the reference model (5.15); the real diamond path is covered by `test/DAv2TokenReserveDiamond.ts`.

### 5.3 Where the money and the DA sit

| Place | Accounting | Contents |
|---|---|---|
| Diamond | `users[id].balance` | The user's spendable USDT. DA purchases, budgets and repayments are debited from it; budget returns, loan proceeds and sale payouts are credited to it |
| Diamond | `tokenReserveBalance` | Marketing shares and fees earmarked for DA. Moves to the node only by `AdminFacet.trancheToNode` (holder); `AdminFacet.claim(amount, true)` (holder) sends it to the holder instead |
| Diamond | `users[id].limit` | Income limit of the user's NFT (a cap, not money). DA sales charge it (5.7) |
| `TokenReserveV2` | `liquidity` | Pool money behind DA. Includes USDT lent out (`debt`), excludes budgets |
| `TokenReserveV2` | `debt` | USDT lent against batches; counted in `liquidity` but not on the address |
| `TokenReserveV2` | `reserved` | Autobuy budgets: on the address, not in `liquidity`, not in the price |
| `DepositTRv2` | `accounted` | USDT received through `deposit` and not poured yet; the only money pours spend |
| `DepositTRv2` | `unaccounted()` | USDT sent by plain transfer; no function moves it |

DA sit in three places, all counted in `supply`:

| Place | Accounting |
|---|---|
| User's wallet (ERC20 balance) | Free DA: the sum of `batches[id][i].free` |
| `TokenReserveV2` address (ERC20 balance) | The `predeposit` DA minted at initialization (never sold or burned) plus all loan collateral (sum of `batches[*][*].collateral`) |
| Nowhere as ERC20 | Unclaimed DA bought by slots: `User.unclaimed` plus the not yet settled share; together counted in `held` |

### 5.4 Price model and supply

State: `liquidity` (L), `supply` (S, all DA including `held`), `minted` (all-time), `held`, `reserved`, `debt`.

```
price()            = floor(L * 1e18 / S)

manual purchase    da = floor(amount * (1000 - BuyFee) * S / (1000 * L))
(_buyNow)          L += amount;  S += da;  minted += da;  da minted to the user's wallet
                   reverts NotEnoughSupply if minted + da > MAX_MINTED

slot purchase      averageMint(a) = S * ((L + a) / L) ^ ((1000 - BuyFee) / 1000) - S    (ABDK 64.64, floored)
(one day, total a) inc = floor(averageMint(a) * 1e18 / a)          // DA per 1 USDT of the day
                   da  = ceil(a * inc / 1e18)                       // <= averageMint(a)
                   reverts NotEnoughSupply if minted + da > MAX_MINTED
                   reserved -= a;  L += a;  S += da;  held += da;  minted += da   (no ERC20 mint yet)

sale               value  = floor(amount * floor(L * 1e18 / S) / 1e18)
(_sale)            payout = floor(value * (1000 - fee) / 1000)     // fee = SellFee or AutoSellFee
                   L -= payout;  S -= amount                       // value - payout stays in L

node pour          L += amount (addLiquidity, no DA minted)
```

- The purchase fee is not paid out anywhere: the full USDT amount enters `liquidity` while DA are minted for
  `(1000 - BuyFee)` of it. Sale fees likewise stay in `liquidity`. Both raise the price for the remaining holders.
- A slot buys one aggregated amount per day at the **average** price of a continuous purchase (the exponent form is
  the integral of buying in infinitesimal pieces at the spot price less the fee). A manual purchase uses the spot
  price less the fee (linear form). For the same amount and pool state the linear form mints at least as many DA.
- Loans do not move the price (debt stays in `liquidity`); the burn of collateral with its written-off debt removes
  both sides (5.8).
- `MAX_MINTED` binds both purchase paths. For a slot the revert aborts the whole `process` call, so the slot cannot
  advance past that day: `tick(k)` and every user action that must catch the slot up revert until the cap is raised
  by an implementation upgrade. Actions that skip the catch-up (`withdraw`, `cancel`, `claim`, `sell`, `loan`,
  `repay`) keep working.

### 5.5 The DA limit

A **cycle** is the period between two NFT purchases of the user (buy, upgrade, rebuy). Each cycle has a limit in USDT:

```
limit = nftPrice * multiplier / 100      // multiplier: percent, >= MIN_MULTIPLIER = 200, fixed at initialize
                                         // (300 on mainnet); no setter
```

`nftPrice` comes from `ResolverFacet.getDaNftInfo(userId)`: the level price recorded when the NFT was last bought,
upgraded or rebought, manually or automatically (`daPrices[tokenId]`), or, for NFTs bought before DA v2, the level
price snapshotted once by `UpgradeInit_DAv2` (`daLegacyPrices[level]`). A non-regular (gift) NFT returns price 0 and
cannot buy DA (`buy`, `enable`, `claimPromo` require `TypeNFT.REGULAR`).

**Opening.** Day numbers are `floor(timestamp / Timing.day)` (UTC days on mainnet). Day 0 of the cycle (`User.day0`)
is the day of its first purchase (manual `buy` or `enable`); until then `day0 = NONE`. The limit opens over the
window:

```
step         = floor(limit / window)                  // set at the first purchase
opened(day)  = 0                                       day < day0
             = step * (k + 1)                          k = day - day0 < window - 1
             = limit                                   k >= window - 1   (the last window day opens the rest)
available    = opened(today) - bought
```

Unbought opened amounts do not expire; they can be bought later in one purchase until the batch's stage 4 day
(3.7, `BatchClosed`). Selling DA never restores the limit.

**Start of a cycle** (`_user(id)`, called by `buy`, `enable`, `topUp`, `claimPromo`, `refreshLimit`): the user's
first such action reads the NFT price and starts the first cycle (`User.started`). A later cycle starts:
- at once, when the diamond calls `newLimit(userId)` after a manual NFT buy, upgrade or rebuy
  (`LibMarketingLogic._processPurchase` with `autoBuy == false`): `_startNewLimit` settles and catches up the old
  schedule, runs due batch stages and claims, resets the limit (`LibDaLimit.startCycle`; unbought rest and promo of
  the old cycle are dropped), keeps the slot if the autobuy is on, and with the autobuy on and an active NFT opens the
  new batch and buys day 0 of the new limit from the budget in the same transaction. If the NFT level is now below
  the level the previous cycle started with (`User.level`) and below `AutoMinLevel` (an expired NFT moved to a lower
  level), the autobuy is turned off first (`BudgetChanged(id, budget, false)`): the budget stays for `withdraw` or
  `cancel`, and the new cycle has no slot. A raised `AutoMinLevel` alone turns nobody off. `User.level` is 0 for a
  cycle started before the field existed, so the rule applies from the user's next cycle;
- deferred, when the diamond calls `markNewLimit(userId)` after an automatic rebuy or renewal of the NFT inside some
  other transaction: only `User.limitPending = true` is set (never reverts). The new cycle starts with the user's next
  action that calls `_user(id)` or with `refreshLimit()`. Until then the placed schedule keeps buying the old limit.
  `sell`, `claim`, `loan`, `repay`, `withdraw` and `cancel` do not start it.
Both calls are no-ops for a user who never touched the pool (`started == false`).

**Promo.** The DAO adds promos per NFT level with `setPromo(level, bonus, start, end)`: `bonus` USDT added to the
limit, claimable in `[start, end)`. Promos of a level are sequential (`start` must be at or after the previous `end`,
else `PromoOverlap`); the active one is the last started one if not ended. `claimPromo()` (once per cycle,
`PromoClaimed` otherwise) adds the bonus:

```
before the first purchase:       limit += bonus                       (step is later computed from the new limit)
window day p < window - 1:       promoOpened = opened(today);  limit += bonus;
                                 promoStep = floor((limit - promoOpened) / (window - 1 - p))
                                 opened(day) = promoOpened + promoStep * (k - p)   for p < k < window - 1
from the last window day on:     limit += bonus; available at once; with the autobuy on it is bought
                                 from the budget in the same transaction
```

**NFT term.** `AccountFacet.getExpiry(userId)` gives the end of the NFT term. With an expired NFT the user cannot
`buy`, `enable`, `topUp`, `claimPromo` or take a `loan` (`MembershipExpired`), and the autobuy schedule is placed only
up to the last slot time before expiry. `withdraw`, `cancel`, `claim`, `sell`, `repay` and `refreshLimit` work
without an active NFT (`refreshLimit` on an expired NFT starts the new cycle without buying).

### 5.6 Purchases and the autobuy subscription

**Manual purchase** `buy(amount, fromBudget)`: requires `buyOpen`, an active regular NFT of level
`>= ManualMinLevel`. Without the subscription: any `amount <= available` from the diamond balance (`fromBudget` must
be false); the first purchase of a cycle opens the window, the slot and the batch. With the subscription on: the
amount must equal the whole `available` (`WholeDayOnly`), paid from the balance or the budget, and only if today is
not bought yet, i.e. `coveredDay < today` and the slot has not processed today (`DayAlreadyBought`). DA are minted to
the wallet at once (`_buyNow`). An amount worth less than one DA unit at the current rate (`_daFor(amount) == 0`)
reverts `ZeroAmount`: no USDT is taken for zero DA. `enable` and `topUp` revert the same way, so a budget worth no DA
unit never reaches a slot. A purchase from the budget inside a user action (`_buyFromBudget`: enabling, the promo, a
new cycle) skips such an amount, and it stays in the budget. In a slot the user's share is floored over the whole
settled period, so a one-wei tail of a schedule loses at most one DA unit, like any rounding.

**Slots.** A DA day has `SLOTS = 144` slots; on DA day `d`, slot `k` comes at `d * day + k * (day / 144)` (one slot
every 10 minutes on mainnet). A user's slot is the time of day of the cycle's first purchase
(`LibDaLimit.firstPurchase`); it is kept across cycles only while the autobuy is on. Each slot buys once per day for
all its subscribers at one price, with no per-user work:

| `Slot` field | Meaning |
|---|---|
| `rate` | Sum of the subscribers' daily amounts on the last processed day |
| `acc` | Running sum of `inc` (DA per 1 USDT, 18 decimals) over processed days |
| `next` | First unprocessed day |
| `pendingUntil` | No scheduled delta after this day (lets `process` jump over idle days) |

`delta[k][day]` holds the change of the slot's daily amount from that day; `accInc[k][day] = acc << 128 | inc` is
written for each day with a purchase.

**Schedule.** A subscriber's schedule is three pieces `(s, e, f, q, r)`: day `s` buys `f`, days `s+1 .. e-1` buy `q`
each, day `e` buys `r` (when `e > s`); `s > e` means empty. `LibDaSubscription._place` builds it from the slot's first
unprocessed day and writes it as deltas (`delta[from] += x; delta[to + 1] -= x`):

```
s = slots[slot].next
w = min(day0 + window - 1, last day whose slot time is before the NFT expiry)
f = (s == coveredDay) ? 0 : stepOf(s)          // today already bought in the user's own transaction
q = stepOf(s + 1)                              // constant over s+1 .. w-1 (step or promoStep)
r = stepOf(w)                                  // the rest of the limit on the last window day
then cut to the budget: f + q * (e - s - 1) + r <= budget
```

Nothing is placed when the subscription is off, the budget is 0, the cycle has no first purchase, the limit is fully
bought, or `s > w`. The schedule covers only the window: after the last window day the subscription buys nothing on
its own; the rest of the budget stays until withdrawn or used by a new cycle (or a late promo).

**Processing** (`LibDaSubscription.process`, `_process`): days `next .. lastDue` of slot `k` in order, where
`lastDue = floor((now - k * slotSeconds) / day)`. On each day `rate += delta`; if `rate > 0` the slot buys `rate`
(formulas in 3.4) and emits `SlotBought`. Days with `rate == 0` beyond `pendingUntil` are skipped in one step. At most
`maxBusy` days **with purchases** are processed per call; if more are due, `next` is saved and the call returns false.

- `tick(k)` (`DA_SERVICE_ROLE`) processes slot `k` with `maxBusy = maxCatchUpDays`, ignoring the return value; the
  backend repeats it until `slots(k).next` passes the due day.
- Every user action on the limit or the budget first runs `LibDaSubscription.prepare`: if the user is subscribed
  with an unspent budget (or `force`, used by `enable`), it processes the user's slot and reverts with
  `SlotLagging` when more than `maxCatchUpDays` busy days are due. It then settles and removes the schedule from the
  slot (`_unschedule`, only from `next` on); the action re-places it at the end. `withdraw` and `cancel` call
  `LibDaSubscription.release` instead: settle and unschedule with no processing and no lag check.
- A day processed late is bought at the price and `BuyFee` of the moment it is processed.
- `maxCatchUpDays` is fixed at initialize (no setter, at least 1); the mainnet value is 10.

**Settlement.** `LibDaSettlement.pending` computes, for the processed and not yet settled days `[from, next-1]`
of the user's schedule, the USDT spent and the DA share:

```
spent = f [if s in range] + q * (m1 - m0 + 1) + r [if e in range]
share = floor( (f * inc[s] + q * (acc[m1] - acc[m0] + inc[m0]) + r * inc[e]) / 1e18 )
```

`settle` moves `spent` from `budget` to `bought` and `share` to `User.unclaimed` (still counted in `held`, not minted);
it runs at the start of every user action and of every `autosell` row (`LibDaBatch.run`). When the budget reaches 0,
`subOn` turns false. A level drop of the NFT (5.5) also turns it off and leaves the budget in place.

**Budget functions** (all `payable` with the transaction fee, 3.13):

| Function | Behavior |
|---|---|
| `enable(amount)` | Requires `autobuyOpen`, active regular NFT of level `>= AutoMinLevel`, and not already on with an unspent budget (`AlreadyOn`). Takes `amount` from the balance into `reserved`, opens the cycle's window, slot and batch if it had no first purchase yet, catches up the slot, buys everything available today from the budget (capped by it), marks today covered, places the schedule |
| `topUp(amount)` | If the subscription is off, behaves as `enable` (with its level check, and the budget left after a level drop is kept and added to). Otherwise requires `autobuyOpen` and adds to the budget; no level re-check |
| `withdraw(amount)` | Returns part of the budget to the balance through `ServiceFacet.depositToUser`. No slot catch-up (`release` settles what was processed and unschedules); the rest is re-placed from the slot's first unprocessed day. Budget 0 turns the subscription off |
| `cancel()` | Returns the whole budget, turns the subscription off; no catch-up |

**Switches.** `setSwitches(buy, autobuy)` (`DA_ADMIN_ROLE`) sets `buyOpen` (gates `buy` and `claimPromo`) and
`autobuyOpen` (gates `enable` and `topUp`). Both are false after initialization. Closed switches stop only new
entries: placed schedules keep buying, `refreshLimit` and `newLimit` still buy day 0 from an existing budget, and
`withdraw`, `cancel`, `claim`, `sell`, `loan`, `repay` are not gated by them.

### 5.7 Batches, claim, auto sale and manual sale

**Batch.** Every cycle has one batch, opened by its first purchase (`LibDaBatch.open`); `User.batchCount` counts
them, the last one is current, `User.live` is the first batch not yet sold out. At opening the batch fixes its day 0
(= the cycle's `day0`), the three stage percents (`AutoSellPercents[0..2]`) and the claim deadline. DA bought in the
user's own transaction and DA claimed from `unclaimed` go to the current batch's `free`.

| `Batch` field | Meaning |
|---|---|
| `free` | Claimed DA not pledged, on the user's wallet |
| `collateral` | Pledged DA, on the pool address |
| `debt` | USDT lent against this batch, all its loans together |
| `day0`, `deadline` | Day of the first purchase; the claim deadline day |
| `percent1..3` | Stage 1-3 shares, per mille of the rest; stage 4 sells everything |
| `stagesDone` | Stages executed, 0..4 |

**Claim.** `claim()` runs the due stages and then moves all `unclaimed` DA to the wallet (minted) and to the current
batch; it reverts with `NothingToClaim` only if nothing was minted. Every other user action (`buy`, `enable`,
`topUp`, `withdraw`, `cancel`, `claimPromo`, `refreshLimit`, `sell`, `loan`, `repay`) and `newLimit` also run the
stages and the claim first. Only `autosell` runs stages without the final claim.

**Claim deadline.**

```
deadline = day0 + window + floor(ClaimDeadline * (stage1 - window) / (120 * 86400))
mainnet:   deadline = day0 + 90 + floor(ClaimDeadline / 86400 s)     // ClaimDeadline in seconds, DAO 120..365 days
```

With the default `ClaimDeadline = 120 days` the deadline equals the stage 1 day (210). A stage whose **planned** day
is before the deadline claims all unclaimed DA (then sells its share as free DA); a stage on or after the deadline
burns its share of the unclaimed DA and sends their payout to the node. The rest stays claimable at any time.

**Auto sale stages** (`LibDaBatch.run` → `_due` → `_stage`). Stage `j` is due from day `batch.day0 + stageJ`. Each
due stage, oldest batch first, in this order:

```
1. unclaimed (current batch only):
     planned stage day < deadline:  claim all unclaimed into the batch
     else:                          burned = floor(unclaimed * p / 1000); held -= burned;
                                    sold at AutoSellFee; payout -> node (Source.UNCLAIMED)
2. free:     sold = floor(free * p / 1000); sold at AutoSellFee; payout through chargeSaleLimit
3. pledged:  burned = floor(collateral * p / 1000); writtenOff = floor(debt * p / 1000);
             S -= burned; debt -= writtenOff; L -= writtenOff        (no payout)
p = percent1, percent2, percent3, then 1000 for stage 4
```

Each share is sold at the current price after the previous one. If free or pledged DA (or unclaimed DA of the
current batch) are found in a batch after its stage 4, they go through one more stage with `p = 1000`, reported as
stage 0 (a safety net). From day `day0 + stage4` the cycle's batch is closed: `buy`, `claimPromo` and purchases
from the budget revert with `BatchClosed` until a new cycle.

Stages run in the first of: `autosell(userIds)` by `DA_SERVICE_ROLE` (reads `AutoSellFee` once per call, runs stages,
no final claim), or any action of the user. The sale price is the price at execution, the claim-or-burn decision uses
the planned stage day.

**Manual sale** `sell(amount, minToBalance)`: runs due stages and the claim, then takes `amount` free DA from the
batches oldest first (`AboveBalance` if short), sells them at `SellFee` (formula in 3.4), burns them from the wallet
and pays the payout through the income limit. If the part credited to the balance (`toBalance` below) is less than
`minToBalance`, the sale reverts `ToBalanceBelowMin(toBalance, minToBalance)` and nothing changes; `0` sets no
minimum. The minimum covers this sale only, not the payouts of stages run first in the same transaction (those charge
the income limit first). It protects the seller from a drop of the income limit or of the price between the
confirmation and the transaction. No NFT term, switch or level check applies.

**Income limit on a sale** (`_salePayout` → `PaymentFacet.chargeSaleLimit`, used by `sell` and by stage free shares):

```
cut = floor(value * SaleLimitPercent / 1000)                 // value before the fee
if incomeLimit >= cut:  toBalance = payout;                       incomeLimit -= cut
else:                   toBalance = floor(payout * incomeLimit / cut); incomeLimit = 0
pool approves payout to the diamond; the diamond pulls toBalance and credits users[id].balance;
the pool sends payout - toBalance to the node (Source.SALE_OVER_LIMIT)
```

Fee destinations: purchase, manual sale and auto sale fees stay in `liquidity`; the loan fee, the over-limit part of
a sale and the payout of burned unclaimed DA go to the node; the transaction fee (BNB) goes to the holder.

### 5.8 Loans against batches

`loan(batch, collateral)` requires loans open (`setLoans`, DAO; open from initialization) and an active NFT, then
runs due stages and the claim, then `LibDaBatch.loan`:

```
checks:  batch < batchCount;  0 < collateral <= batch.free;  now >= User.loanAfter
         stagesDone < 4  and  batch.day0 + stageDay(stagesDone) >= today + loanCutoff      (else AutoSaleSoon)
         value(collateral) >= MIN_COLLATERAL = 100 USDT                                   (else CollateralTooSmall)
         liquidity - debtTotal >= debt                                                    (else NotEnoughLiquidity)
debt  = floor(value * LoanLtv / 1000)
fee   = floor(debt * LoanFee / 1000)
batch.free -= collateral; batch.collateral += collateral; batch.debt += debt; pool debt += debt
User.loanAfter = now + loanInterval
collateral DA move from the wallet to the pool address; debt - fee -> the user's diamond balance;
fee -> node (Source.LOAN_FEE)
```

- No interest. The income limit is not checked or charged. Several loans per batch add up; `loanAfter` is per user.
- `repay(batch, amount)` runs due stages first, then requires `0 < amount <= batch.debt` (`LoanOverpayment`), takes
  `amount` from the diamond balance (`takePayment`, action `REPAY`) and releases
  `floor(collateral * amount / debt)` (all of it on full repayment) back to the wallet. Not gated by the NFT term or
  `setLoans`.
- At each stage the stage's share of the collateral is burned from the pool address together with the same share of
  the debt, which is written off from both `debt` and `liquidity` (the lent money left with the user). Stage 4 burns
  the rest. The user receives nothing for the burned collateral.

### 5.9 Timing profile

`LibDaStorage.Timing` is written once by `initialize` and has no setter. `LibDaBatch.checkTiming` requires
`day >= 144`, `day % 144 == 0`, `window >= 2`, `window < stage1 < stage2 < stage3 < stage4`, `loanInterval > 0`;
on chain id 56 (BSC mainnet) only the mainnet values below pass (`WrongTiming`).

| Field | Meaning | Units | Mainnet value |
|---|---|---|---|
| `day` | Length of a DA day (slot length = `day / 144`) | seconds | 86 400 (slot 600 s) |
| `window` | Opening window; its last day opens the rest | days | 90 |
| `stage1` | Auto sale stage 1, from batch day 0 | days | 210 |
| `stage2` | Stage 2 | days | 300 |
| `stage3` | Stage 3 | days | 390 |
| `stage4` | Stage 4: sells everything; the batch closes for purchases and promo | days | 455 |
| `loanInterval` | Minimum time between two new loans of a user | seconds | 604 800 (7 days) |
| `loanCutoff` | No new loan this many days before the batch's next stage | days | 30 |

Test profiles with a short day (for example a 144-second DA day) are in `scripts/helpers/daTiming.ts`; they reach
only non-mainnet chains. The claim deadline scales with the profile's `stage1 - window` gap (5.7). The node's pour
interval is real time and does not depend on the profile.

### 5.10 Parameters

DAO parameters live in the diamond (`ParametersFacet.getParameter(field, index)`); the pool reads each at the time
of the operation. Defaults and ranges are set by `LibParametersLogic.initDa` (run by `UpgradeInit_DAv2`).

| Field | Meaning | Units | Default | DAO range | When it takes effect |
|---|---|---|---|---|---|
| `BuyFee` | Purchase fee (stays in the pool) | ‰ | 100 | 100-200 | Each manual purchase; each slot day when processed |
| `SellFee` | Manual sale fee (stays in the pool) | ‰ | 150 | 100-200 | Each sale |
| `AutoSellFee` | Auto sale fee, also on burned unclaimed DA | ‰ | 200 | 200-250 | Each stage run |
| `AutoSellPercents[0..2]` | Stage 1-3 share of the rest | ‰ | 250 / 400 / 500 | 250-400 / 400-600 / 500-700 | Fixed into a batch when it opens |
| `ClaimDeadline` | Claim period after the window | seconds | 120 days | 120-365 days | Fixed into a batch when it opens |
| `LoanLtv` | Debt per collateral value | ‰ | 800 | 700-800 | New loans |
| `LoanFee` | Fee of the debt, to the node | ‰ | 150 | 50-250 | New loans |
| `ManualMinLevel` | Minimum NFT level for `buy` | level | 3 | 1-10 | Each `buy` |
| `AutoMinLevel` | Minimum NFT level for `enable` | level | 4 | 1-10 | `enable` (and `topUp` when off); a new cycle after a level drop below it (5.5) |
| `SaleLimitPercent` (diamond) | Income limit charged per sale value | ‰ | 100 | 100-500 | Each sale and stage |

Fixed in code or at initialization: `MIN_MULTIPLIER = 200` (%), `multiplier` (deploy script: 300), `MAX_MINTED`,
`SLOTS = 144`, `MIN_COLLATERAL = 100 USDT`, `maxCatchUpDays` (at least 1; deploy script: 10), `predeposit`, the
timing profile.

### 5.11 DepositTRv2 (the node)

The node collects USDT for the pool and adds it to `liquidity` gradually, without minting DA. It has no withdrawal.

**In.** `deposit(amount, source)` pulls `amount` by `transferFrom` from the caller and adds it to `accounted`. Each
`IDepositTRv2.Source` has exactly one allowed caller (`_isCallerOf`, else `WrongSource`):

| Source | Caller | Origin |
|---|---|---|
| `TRANCHE` | diamond | `AdminFacet.trancheToNode(amount)` (holder): part of the diamond's `tokenReserveBalance` |
| `REQUEST_PAYMENT` | diamond | `PaymentFacet.payRequest` (any wallet, backend signature, each request once) |
| `LOAN_FEE` | current pool (`diamond.getContracts().tokenReserve`) | Loan fee |
| `SALE_OVER_LIMIT` | current pool | Sale payout not covered by the income limit |
| `UNCLAIMED` | current pool | Payout of unclaimed DA burned after the claim deadline |
| `HOLDER` | diamond's holder (`getHolderAddress()`) | Direct top-up |

USDT that reaches the node any other way is not counted (`unaccounted()`) and no function spends it.

**Out.** Only into the pool, through `TokenReserveV2.addLiquidity(amount)`, which accepts only the node stored in
the pool at initialization (`OnlyNode`). While the only DA are the `predeposit` DA minted at initialization
(`supply <= predeposit`: before the first purchase, or after every user DA is sold or burned) it reverts `NoHolders`:
a pour would raise the price of DA nobody can sell. Both `pour` and `pourByHolder` revert with it. `predeposit` is a
storage field written by `initialize`; a pool initialized before the field reads 0 and has no such guard:

```
pour()  (DA_SERVICE_ROLE; at most once per interval since lastPour)
    amount = min( floor(accounted * percent / 1000), floor(pool.liquidity() * POOL_CAP / 1000) )   // POOL_CAP = 200
    lastPour = now; accounted -= amount; pool.addLiquidity(amount)
pourByHolder(amount)  (holder only)
    any amount <= accounted; no cap, no interval, does not move lastPour
```

**Settings.** `percent` (‰ of `accounted` per regular pour, `MIN_PERCENT = 30` to `MAX_PERCENT = 1000`) and
`interval` (`MIN_INTERVAL = 1 days` to `MAX_INTERVAL = 30 days`), set by `setPercent` / `setInterval`
(`DA_ADMIN_ROLE`) and at `initialize` (initial values: 30 ‰ and 1 day). `POOL_CAP` and the ranges are constants.

**Wiring.** The node stores only USDT and the diamond. It resolves the pool, the holder and the roles from the diamond
on every call; the pool stores the node address at initialization with no setter. Roles come from the diamond's
AdminContract. Storage: `NodeStorage` at the ERC-7201 slot of `"rwa.storage.DepositTRv2"`. The proxy is initialized
in its deployment transaction.

### 5.12 Diamond ↔ DA interface and trust

**Calls from TokenReserveV2 to the diamond:**

| Diamond function | Guard on the diamond side | Used for |
|---|---|---|
| `ViewFacet.getUserIdAndBan` | view | Caller's `userId` and ban flag for every user action (`UnknownUser` for 0, `UserBanned` if banned) |
| `ViewFacet.getUserIdByAddress`, `getUserAddressById` | view | `userId` of an address for `unclaimedOf`; wallet for mint, burn and payments |
| `ResolverFacet.getDaNftInfo(userId)` | view | NFT price for the limit, level, regular or gift |
| `AccountFacet.getExpiry(userId)` | view | NFT term (5.5) |
| `ParametersFacet.getParameter(field, index)` | view | DAO parameters (5.10) |
| `ViewFacet.getContracts().adminContract.hasRole` | view | `DA_SERVICE_ROLE`, `DA_ADMIN_ROLE` |
| `ViewFacet.getDaoAddress()` | view | `onlyDao` |
| `ViewFacet.getTxFee()`, `getHolderAddress()` | view | Transaction fee check and its recipient |
| `PaymentFacet.takePayment(user, amount, action)` | `onlyTokenReserve` | Debits the user's balance and transfers USDT to the pool; actions `DA_PURCHASE`, `DA_BUDGET`, `REPAY` |
| `ServiceFacet.depositToUser(user, amount, source)` | `SERVICE_ROLE` | Pulls USDT from the pool (after `forceApprove`) and credits the user: budget returns ("DA budget"), loan proceeds ("DA loan") |
| `PaymentFacet.chargeSaleLimit(userId, value, payout)` | `ADMIN_ROLE` | Charges the income limit, credits and pulls the covered part (5.7) |

The pool therefore holds the diamond's general `ADMIN_ROLE` and `SERVICE_ROLE` (granted at deployment).

**Calls from the diamond to TokenReserveV2** (all `onlyDiamond`):

| Pool function | Diamond caller | Effect |
|---|---|---|
| `newLimit(userId)` | `LibMarketingLogic._processPurchase` for `buyNFT`, `upgradeRegular`, `upgradeGift`, `reBuy` | Starts the new cycle at once (5.5). Runs before the diamond replaces the income limit, so stages due now charge the old one |
| `markNewLimit(userId)` | `_processPurchase` for an automatic rebuy or renewal (`_autoBuy`) | Sets `limitPending`; never reverts for the user |
| `changeWallet(old, new)` | `LibResolverLogic.changeUserAddress` (from `DaoFacet.changeWallet` and `AccountFacet.sellBusiness`) | Moves the whole DA balance of `old` to `new` with `_transfer`; unclaimed and pledged DA stay with the `userId` |

The diamond also sends USDT to the node (`trancheToNode`, `payRequest`) and holds the node address in
`additionalContracts[DA_NODE_CONTRACT]`.

**Trust, pool → diamond.** The pool takes as given: the `userId` ↔ address mapping, NFT price, level, type and term,
parameter values (ranges are enforced in the diamond), the DAO address, roles, the transaction fee and holder.
`_takeBalance` credits `liquidity` or `reserved` without checking its own USDT balance; it relies on `takePayment`
transferring exactly `amount`.

**Trust, diamond → pool.** `takePayment` lets the current `contracts.tokenReserve` debit any user's balance by any
amount; with `ADMIN_ROLE` and `SERVICE_ROLE` the pool can also call every other function behind those roles. The
diamond calls the pool inside its own NFT purchase and wallet change transactions, and during `newLimit` the pool
calls back into the diamond (`chargeSaleLimit` for due stages) and into the node (`deposit`). The pool has no reentrancy guard; its
external calls go only to the diamond, USDT, the node and the holder.

**Trust, node.** The node trusts the diamond for the holder, the current pool address and the roles; the pool trusts
the node only as a source of `addLiquidity`, which can only raise the price.

### 5.13 Access control

User functions identify the caller by `getUserIdAndBan(msg.sender)` (`UnknownUser` if 0, `UserBanned` if the diamond
bans the account) and are `payable` with
`payFee`: `msg.value` must equal `ViewFacet.getTxFee()` (`WrongValue`) and is forwarded to the holder; a failed
transfer does not revert, the fee stays on the pool, and the diamond's holder takes it with `withdrawNative(to)`.

**TokenReserveV2**

| Function | Who | Other conditions |
|---|---|---|
| `initialize(...)` | Anyone, once (`initializer`) | Pulls `predeposit` from the caller; `limitMultiplier >= 200`; `catchUpDays >= 1`; timing check |
| `setSwitches(buy, autobuy)` | `DA_ADMIN_ROLE` | |
| `setLoans(open)` | DAO | |
| `setPromo(level, bonus, start, end)` | DAO | Level 1-10, `bonus > 0`, `end > start`, no overlap |
| `addLiquidity(amount)` | Node (address stored at initialize) | `amount > 0`; DA beyond the `predeposit` exist (`NoHolders`) |
| `tick(k)` | `DA_SERVICE_ROLE` | `k < 144` |
| `autosell(userIds)` | `DA_SERVICE_ROLE` | |
| `newLimit`, `markNewLimit`, `changeWallet` | Diamond | |
| `buy(amount, fromBudget)` | User | `buyOpen`, active NFT, regular, level `>= ManualMinLevel` |
| `enable(amount)` | User | `autobuyOpen`, active NFT, regular, level `>= AutoMinLevel` |
| `topUp(amount)` | User | Active NFT, `autobuyOpen`; as `enable` when off |
| `withdraw(amount)`, `cancel()` | User | None |
| `withdrawNative(to)` | Holder of the diamond (`OnlyHolder`) | Sends the whole native balance of the pool to `to`; `ZeroAddress`, `ZeroAmount` when empty |
| `claimPromo()` | User | `buyOpen`, active NFT, regular, active promo for the level |
| `refreshLimit()` | User | `limitPending` |
| `claim()`, `sell(amount, minToBalance)`, `repay(batch, amount)` | User | None (`sell`: the payout to the balance at least `minToBalance`) |
| `loan(batch, collateral)` | User | Loans open, active NFT |
| `transfer`, `transferFrom` | - | Always revert |
| `fallback()` | Anyone | DELEGATECALL to the view-only reader |

**DepositTRv2**

| Function | Who |
|---|---|
| `initialize(...)` | Anyone, once (run inside the proxy deployment) |
| `deposit(amount, source)` | The one caller of `source` (table in 3.11) |
| `pour()` | `DA_SERVICE_ROLE`, once per `interval` |
| `pourByHolder(amount)` | Diamond's holder |
| `setPercent`, `setInterval` | `DA_ADMIN_ROLE` |

`DA_SERVICE_ROLE` and `DA_ADMIN_ROLE` are the same `keccak256` constants in both contracts and are held in the
diamond's AdminContract.

### 5.14 Invariants and rounding

Invariants a reviewer can check after any sequence of calls (several are asserted by the reference model, 3.15):

1. `minted <= MAX_MINTED`; `minted` never decreases; `supply <= minted`.
2. `supply == totalSupply() + held` (every change of `supply` either mints/burns ERC20 DA or moves `held`).
3. `held >= Σ_users (unclaimed + pending share)`: the slot mints `ceil(rate * inc / 1e18)` while each user's share
   is floored over the whole settled period, so the sum of shares never exceeds what was minted.
4. `reserved == Σ_users (budget - pending spent)`: the slot subtracts the day's `rate` from `reserved` when it buys;
   users subtract their part from `budget` when they settle. A placed schedule never exceeds the budget.
5. `USDT.balanceOf(pool) == liquidity - debt + reserved` (more only if USDT is sent to the pool directly).
6. `debt == Σ batch.debt <= liquidity`; a batch with `collateral == 0` has `debt == 0`.
7. `balanceOf(wallet of id) == Σ_i batches[id][i].free`; `balanceOf(pool) == predeposit + Σ batch.collateral`.
8. `price()` never decreases: purchases and sales leave their fees in `liquidity`, pours add money only, and a
   collateral burn writes off per burned DA at most `LoanLtv` times the price at the loan, which is below the
   current price.
9. Per user: `bought <= opened(today) <= limit`; `subOn` implies a slot; after settlement `subOn` implies
   `budget > 0`.
10. Slot bookkeeping: `rate + delta[day] >= 0` on every processed day (schedules are added and removed by symmetric
    `_apply` calls); every day inside a user's placed schedule that the slot processed has `rate > 0` and an
    `accInc` entry, which `pending` relies on.
11. Node: `accounted <= USDT.balanceOf(node)`; pours spend only `accounted`.

Rounding directions (all toward the pool or the node unless stated):

| Quantity | Rounding |
|---|---|
| `price()`, `_value` | Floor (twice in `_value`) |
| Manual purchase DA | Floor |
| Slot `inc` / slot `da` / user share | Floor / ceil (bounded by `averageMint`) / floor per settled period |
| Sale payout | Floor; the remainder stays in `liquidity` |
| `chargeSaleLimit` | `cut` floor (in the user's favor by under 1 wei), `toBalance` floor (the remainder to the node) |
| Loan `debt`, `fee` | Floor |
| Repay `released` | Floor; full repayment releases all |
| Stage shares (`sold`, `burned`, `writtenOff`) | Floor; stage 4 takes the whole rest |
| Daily `step`, `promoStep` | Floor; the last window day opens the remainder |
| Claim deadline day | Floor |
| Node pour amount and cap | Floor |

### 5.15 Reference model and model-based tests

- `scripts/sim/dav2/model.ts`: an independent TypeScript model of the rules, per user and per day, with no slot
  aggregation or deltas (a slot day is computed from the list of its buyers). Amounts are `bigint` wei; only the
  fractional power of the slot price uses doubles. Every action runs as a transaction (state restored on `Revert`),
  and `checkInvariants()` runs after each one: USDT conserved across users, pool and node; DA conserved
  (`supply == predeposit + held + Σ free + Σ collateral`); `debt == Σ batch.debt <= liquidity`;
  `Σ unclaimed <= held`; `bought <= opened <= limit`; no debt without collateral; the price never goes down. A broken
  rule throws `Violation`.
- `scripts/sim/dav2/fuzz.ts`: seeded random runs of the model: users at random levels, promos, slot ticks with skips
  and backend outages, `autosell` rows, node pours and tranches, DAO parameter changes, NFT upgrades, rebuys and
  automatic rebuys, NFT expiry, and random user actions (many revert on purpose). It can record every call with its
  outcome for replay. Run: `npx ts-node scripts/sim/dav2/fuzz.ts --seeds 20 --users 80 --days 600 [--outage 0.01]
  [--catchup 10]`.
- `test/DAv2Model.ts`: worked examples of the rules on the model (limit, promo, subscription, upgrade and rebuy,
  pool, sale, batches and auto sale, claim deadline, loans, node) plus random runs that must keep the invariants and
  exercise every action and event kind.
- `test/DAv2TokenReserve.ts`: the main check of the real code. It records fuzz runs of the model and replays them
  call by call against `TokenReserveV2` through `contracts/test/TokenReserveV2Harness.sol` (same libraries, the
  diamond replaced by the model's world, time as an argument). After each call it compares the outcome (success or
  the same revert), the slot days processed, and the user's bought, budget, limit, slot, DA, balance and income limit;
  at the end the pool, `held` and the node. USDT must match exactly; DA and payouts within `1e-9` relative plus
  `1e6` wei (ABDK against doubles). Stage one: limit, promo, subscription, sale. Stage two adds batches, auto sale with
  the claim deadline, the income limit, loans, the node, DAO parameters and automatic rebuys. Further suites cover
  NFT expiry and a short test profile. Seeds: `DAV2_SEEDS`, `DAV2_STAGE2_SEEDS`, `DAV2_DEMO_SEEDS`, for example
  `DAV2_SEEDS=6 DAV2_STAGE2_SEEDS=6 npx hardhat test test/DAv2TokenReserve.ts`.
- `test/DAv2Breaker.ts`: adversarial edge cases (slot boundaries, midnight, window days 88-90, budgets of 1 wei,
  lagging slots, crowds in one slot) run on both the model and the subscription prototype
  `contracts/sim/SubscriptionSim.sol`, comparing state and the projected slot schedule after every call. It targets
  the prototype of the slot mechanism, not `TokenReserveV2` itself. Seeds: `DAV2_BREAKER_SEEDS`,
  `DAV2_BREAKER_FROM`; `DAV2_FINDINGS=1` runs the recorded prototype findings (kept skipped).
- Other DA v2 suites: `test/DAv2TokenReserveDiamond.ts` (the pool with the real diamond: balances, slot and stages by
  the backend role, sale through the income limit, loans, promo, switches, `newLimit` / `markNewLimit` /
  `changeWallet`), `test/DAv2Diamond.ts` (diamond parameters and ranges), `test/DAv2Node.ts`, `test/DAv2Reader.ts`
  (reader rules and the fallback), `test/DAv2RequestPayment.ts`, `test/DAv2DemoTiming.ts` (short profile with the real
  diamond), `test/DAv2Sizes.ts` (EIP-170 size of the pool, its libraries, the reader and the node).

## 6. FinPro: the investment products line and its core contracts

FinPro is a line of investment products that runs beside the main platform (the diamond). A FinPro user is a diamond
user: every FinPro contract keys its state by the diamond user id (`uint64 userId`), resolved from `msg.sender` with
`ViewFacet.getUserIdByAddress`. Positions, balances, requests and the tree place therefore follow the account through
a wallet change.

The contracts are thin on purpose. The backend computes every amount: tree marketing, passive income, position
bodies, earn caps, refunds. The contracts keep only what cannot be left to a backend signature or a relayer batch:
the spending of the diamond NFT income limit, marketing balances, a passive counter, position owners and statuses,
withdrawal requests and the reserve that pays them, daily caps and a pause.

One product is wired: FinCore, served by `FinCoreInvestV2` (product id 2). Amounts are
in payment-token (USDT) base units. A "day" is `block.timestamp / 1 days`, a UTC day.

### 6.1 Components

| Contract | File | Deployed as | Purpose |
|---|---|---|---|
| `FinTree` | `contracts/products/FinTree.sol` | transparent proxy | Binary referral tree shared by all products of the line |
| `FinParams` | `contracts/products/FinParams.sol` | transparent proxy | Marketing parameters the backend computes with; versioned earn caps per product |
| `FinLedger` | `contracts/products/FinLedger.sol` | transparent proxy | Spends the NFT limit in the diamond and credits marketing balances; passive counter; refunds; closing positions; daily caps; pause. Holds no tokens |
| `FinClaim` | `contracts/products/FinClaim.sol` | transparent proxy | Withdrawal requests and the USDT reserve they are paid from |
| `FinCoreInvestV2` | `contracts/products/FinCoreInvestV2.sol` | transparent proxy | FinCore invest contract: tree entry, deposits, positions (owner and status). Holds deposited USDT |
| `FinCoreInvest` | `contracts/products/FinCoreInvest.sol` | plain contract | Earlier entry contract: join only (the "claim spot"), no deposits, no funds |
| `FinProFacet` | `contracts/diamond/facets/FinProFacet.sol` | diamond facet | User consent, `consumeLimitForFinPro` for FinLedger, deposits from the diamond balance |
| `CardsPaymasterRWA` | `contracts/products/CardsPaymasterRWA.sol` | plain contract | Card payout pool, not connected to FinPro (6.9) |
| `FinPro`, `FinProNFT` | `contracts/FinPro.sol`, `contracts/FinProNFT.sol` | plain contracts | Older standalone product (6.10) |

Interfaces: `contracts/interfaces/IFinTree.sol`, `IFinParams.sol` (the part products read), `IFinProduct.sol`
(`IFinProduct`: the hooks FinLedger calls; `IFinProductDeposit`: the hook the diamond calls), `IFinClaim.sol`
(`createRequest`), and `contracts/diamond/interfaces/IFinProFacet.sol` (`consumeLimitForFinPro`).

Calls between contracts:

| Caller | Callee | Function | Moves tokens |
|---|---|---|---|
| `FinCoreInvestV2` | `FinTree` | `registerById` on a join or a user's first deposit | no |
| `FinLedger` | diamond | `consumeLimitForFinPro` in `recordBatch` | no |
| `FinLedger` | product | `reinvestInto`, `closePositions`, `refund`, `positionState`, `productId` | no |
| `FinLedger` | `FinClaim` | `createRequest` | no |
| diamond (`depositToFinPro`) | product | USDT `transfer`, then `depositFromDiamond` | yes, diamond to product |
| `FinClaim` (`sweep`) | diamond | `depositToTokenReserve` (the diamond pulls the tokens) | yes, FinClaim to diamond |
| all FinPro contracts | diamond | views: `getUserIdByAddress`, `getUserAddressById`, `getContracts().adminContract`, `isMembershipActive`, `getUserTokenInfo` | no |

Products and FinClaim never call a diamond function that moves money out of the diamond. The diamond pushes money to
a product only inside `depositToFinPro`, which the user calls.

### 6.2 FinTree

A binary tree keyed by diamond user id; `IFinTree.Node` holds `up`, `left`, `right`, `sponsor`, `subtreeSize`,
`depth`, `joinedAt`, `exists`.

- `initialize(diamond_, treeName, rootUser, writer)` places the root (it must be a diamond user), gives the first
  writer its rights and sets the tree active.
- Only writers place users (`register`, `registerById`), and only while `active` is true. The user must not be in the
  tree (`UserExists`); the sponsor must be (`NoReferal`; an unknown sponsor address resolves to id 0, which never
  exists).
- Placement: from the sponsor, descend into the child with the smaller `subtreeSize` (left on a tie) until a node with
  a free slot is found; the left slot is taken first. Then `subtreeSize` grows by one on every ancestor, so the cost of
  a placement is linear in the depth. This is the main tree's algorithm (`LibTreeLogic`).
- Nodes are never moved or removed. `getUpperUsers` walks `up` (the placement parent), not `sponsor`.
- `transferWriter(newWriter)`: a writer hands its right to a contract (`newWriter` must have code and not be a writer
  already) and loses it. It works while the tree is inactive. `setWriter(writer, status)` under `SECURED_ROLE`
  accepts any non-zero address. `setActive` under `ADMIN_ROLE` opens or closes placement for all writers.
- `UserPlaced` carries the addresses of the moment; the id behind an address can change after a wallet change.

### 6.3 FinParams

Stores the values the backend computes marketing with; it validates and versions them.

- `directPercent` and `levelPercents` (1 to `MAX_LEVELS` = 22 entries) are set together by `setPercents`; their sum
  must not exceed `DENOMINATOR` = 10000 bps.
- `matchingPercent` (the Matching Bonus: a percent of the marketing credited to personal invitees, paid to the
  sponsor) is outside that sum, at most 10000, 0 means off. `initialize` does not set it.
- `depthTiers`: `minDeposit` strictly ascending, `depth` non-decreasing and at most 22. `depthFor(deposit)` returns the
  depth of the highest tier reached, 0 below the first.
- `company`: a non-zero address.
- Every change of percents, Matching Bonus, tiers or company bumps `rulesVersion` and records the block time.
- Products: `setProduct(productId, name, baseCap, marketingBonus)` appends a version `{baseCap, marketingBonus,
  effectiveAt}` (bps of the position body); `productId` and `baseCap` must be non-zero. Old versions stay readable.
  Product versions do not bump `rulesVersion`.
- All setters require `FINPRO_ADMIN_ROLE` and take effect in their block; there is no timelock.

On chain, only `FinCoreInvestV2` reads FinParams: `currentProductVersion(productId)` stamps `paramsVersion` on a new
position, and reverts for an unknown product, so no position opens until FinParams knows the product. Earn caps,
percents, tiers and the Matching Bonus are applied by the backend only; the contracts do not tell Matching Bonus
apart from other marketing.

### 6.4 FinLedger

State (`LedgerStorage`): `diamond`, `claim`, `paused`, `userDailyCap`, `totalDailyCap`, daily spend per user and in
total, `batchBlock` (batch id registry), `productContracts`, and per `(userId, productId)`: `credited` (all marketing
ever credited), `balances` (marketing not yet reinvested, compounded or withdrawn), `autoCompound`, `passiveUsed`,
`passiveCompound`. Also `creditedByProduct`, `marketerSince` per user, `usedSignatures`.

**Marketing credit: `recordBatch(entries, batchId)`** (relayer). An `Entry` is `{userId, maximumCredit, products:
Share[]}`, a `Share` is `{productId, weight}`.

1. Not paused, non-empty, `batchId` unused; `batchBlock[batchId] = block.number`.
2. Per row: `userId` strictly greater than the previous row's; at least one share, each product connected, none
   twice. `requested = min(maximumCredit, user's daily left, total daily left)`; `requested` is reserved in the
   user's daily spend.
3. One call `consumeLimitForFinPro(userIds, requested, batchId)`. FinLedger checks that the result has one value per
   row and that no value exceeds `requested` (`WrongPayed`).
4. Per row: the unused part `requested - payed` goes back to the user's daily spend; the first non-zero `payed` sets
   `marketerSince`; `RecipientRecorded` is emitted; `payed` is split over the shares by `Math.mulDiv(payed, weight,
   totalWeight)` rounding down, the remainder going to the first share with the largest weight (all to the first
   share when all weights are 0); each part adds to `credited`, `creditedByProduct` and `balances`
   (`MarketingRecorded`, emitted for zero parts too).
5. The total daily spend grows by the sum of `payed`; `BatchRecorded(batchId, rows, total, keccak256(abi.encode(entries)))`.

A row without consent, limit or an active NFT, or with an unknown user id, gets 0 and does not revert the batch. The
part of `maximumCredit` not paid is not recorded on chain beyond the event.

**Marketing out.**

- `reinvest(productId, positionId, amount, ...)` (signed): debits `balances`, then `product.reinvestInto`. Allowed
  while auto compound is on. No daily caps.
- `requestWithdraw(productId, amount, ...)` (signed): reverts `AutoCompoundOn` while auto compound is on; debits
  `balances`; creates a `MARKETING` request in FinClaim. No daily caps.
- `setAutoCompound(productId, enabled, ...)` (signed): sets the flag only; no funds move.
- `compoundMarketing(productId, entries, batchId)` (relayer): see 6.12.

**Passive.** Passive income accrues only in the backend. On chain there is one counter, `passiveUsed`, the passive
that has left the backend's books; it never decreases.

- `requestPassiveWithdraw(productId, amount, expectedUsed, ...)` and `reinvestPassive(productId, positionId, amount,
  expectedUsed, ...)` (signed, with `userId` in the signed struct): `passiveUsed` must equal `expectedUsed`
  (`PassiveUsedChanged`), the whole amount must fit the daily caps (`DailyCapExceeded`), then `passiveUsed += amount`.
  The first creates a `PASSIVE` request, the second calls `product.reinvestInto`. Both are blocked by the pause.
- `setPassiveCompound(productId, percent, ...)` (signed): stores a percent in bps (at most 10000); 0 switches the
  compound off. On chain only zero versus non-zero matters.
- `recordPassiveCompound(productId, entries, batchId)` (relayer): see 6.12.

**Positions.** `requestRefund(productId, positionId, amount, ...)` (signed): not paused; the whole amount must fit
the daily caps; `product.refund(userId, positionId)` marks the position `REFUNDED`; a `BODY` request is created for
the signed amount. `closePositions(productId, positionIds)` (relayer, not paused) forwards to the product.

**Admin** (`FINPRO_ADMIN_ROLE`): `setPaused`; `setDailyCaps` (`0 < user <= total <= type(uint224).max`);
`setProductContract` (non-zero, and the contract's `productId()` must match; an existing mapping can be replaced);
`setClaim` (non-zero, once).

`batchBlock(batchId)` lets the relayer find out after an RPC timeout whether a batch went through.

### 6.5 FinClaim

Requests: `{userId, productId, status, createdAt, fundedAt, amount (uint128), kind}`; `kind` is `MARKETING`,
`PASSIVE` or `BODY`. Ids start at 1. Status goes `PENDING -> FUNDED -> CLAIMED` or `FUNDED -> EXPIRED`.

- `createRequest`: FinLedger only (`NotLedger`); amount non-zero; status `PENDING`. FinLedger has already debited the
  marketing balance, the passive counter or the position.
- `deposit(amount)` (`FINPRO_ADMIN_ROLE`): pulls tokens from the caller, `reserve += amount`.
- `withdrawReserve(amount, recipient)` (`FINPRO_ADMIN_ROLE`): only from `reserve`, the part not given to requests.
- `fund(requestIds)` (relayer): every id must be `PENDING`, else the call reverts; each becomes `FUNDED` with
  `fundedAt = now`; `reserve -= total` (reverts `InsufficientReserve`), `outstanding += total`. No tokens move.
- `claim(requestIds, deadline, signature)` (signed): every request must belong to the caller's user id, be `FUNDED`
  and not expired (`now <= fundedAt + CLAIM_TTL`, 365 days); all become `CLAIMED`; one transfer of the total to
  `msg.sender`.
- `sweep(requestIds)` (anyone): `FUNDED` and expired requests become `EXPIRED`, others are skipped;
  `outstanding -= total`; FinClaim approves the diamond and calls `depositToTokenReserve(total)`, which pulls the
  tokens into the diamond and adds them to its token reserve balance.

There is no pause and no cancellation; a `PENDING` request has no expiry.

### 6.6 FinCoreInvest and FinCoreInvestV2

`FinCoreInvest` (not upgradeable; `tree` and `diamond` immutable) only has `join(sponsor, deadline, signature)`: a
`FINCORE_SIGNER_ROLE` signature, a diamond user with an NFT (`tokenId != 0` and `level != 0`, regular or gift; no
expiry check), then `FinTree.registerById`. `transferTreeWriter` (`SECURED_ROLE`) hands the tree writer right to the
next contract, after which `join` reverts in FinTree. The deployment hands it to `FinCoreInvestV2`.

`FinCoreInvestV2` (upgradeable):

- `join(sponsor, ...)` (signed): like v1, and the NFT must also be active (`isMembershipActive`).
- `deposit(positionId, amount, sponsor, ...)` (signed): a user not yet in the tree is placed under `sponsor` with the
  same checks as `join`; for a user already in the tree `sponsor` is ignored and an active NFT is required. Then the
  target position is resolved (6.12), `balance += amount`, `Deposited`, and the tokens are pulled from the caller.
- `depositFromDiamond(userId, positionId, amount, sponsor)`: diamond only; same as `deposit` for the user's current
  address, without a signature (the diamond checks its own) and without a transfer (the diamond sent the tokens
  before the call; the contract does not check their arrival).
- `reinvestInto`, `closePositions`, `refund`: FinLedger only. No tokens move.
- `withdrawFunds(amount, recipient)` (`FINCORE_ADMIN_ROLE`): sends deposits out ("to the strategy"), up to `balance`.
- `transferTreeWriter` (`SECURED_ROLE`).

`Position` keeps `owner`, `openedAt`, `paramsVersion`, `status`; the fields `initialDeposit` and `body` are never
written and stay for the storage layout.

### 6.7 Diamond side: FinProFacet

Storage `LibFinProStorage.FinProStorage` at `keccak256("diamond.standard.finpro.storage")`: `ledger`, `consent`
(by user id), `products` (product id to invest contract).

**The NFT income limit.** `User.limit` in the diamond caps what an account may receive from the main platform's
marketing; an NFT purchase or AutoBuy (`LibMarketingLogic._processPurchase`) and a gift activation
(`LibResolverLogic.activateGift`) replace it. Main marketing payouts
(`LibMarketingLogic.distributeToUser`, `_unfreeze`, `LibPaymentLogic.reduceLimit`), the DA sale
(`LibPaymentLogic.chargeSaleLimit`) and FinPro spend it. FinPro marketing is "paid" by lowering this limit; no
tokens leave the diamond.

- `approveFinPro()` / `revokeFinPro()`: the caller sets or clears its own consent (`UserFlagSet` with
  `FINPRO_CONSENT`). Consent alone spends nothing.
- `consumeLimitForFinPro(userIds, amounts, batchId)`: callable only by `ledger` (`NotFinProLedger`). Per row: if the
  user consents, has `limit > 0` and an active NFT, `payed = min(amount, limit)` and the limit drops by `payed`;
  otherwise 0. Every row emits `FinProLimitConsumed(userId, amount, payed, newLimit, batchId)`. No tokens move, no
  AutoBuy, no fee, no ban check. There is no cap here; the caps live in FinLedger.
- `depositToFinPro(productId, positionId, amount, sponsor, deadline, signature)`, modifiers `notBanned`,
  `nonReentrant` (diamond-wide lock) and `payFee` (`msg.value` must equal `txFee`, forwarded to `holder`):
  1. `LibSignatureLogic.verify` over `FinProDeposit(...)`: diamond domain, `SIGNER_ROLE`. As for every diamond
     signature, the check is skipped while the DAO has turned verification off (`DaoFacet.signatureVerifyStatus`).
  2. `products[productId]` must be set, `amount > 0`, `balance >= amount` (the withdrawable balance; the accumulative
     balance is not used).
  3. `fee = amount * FinProDepositFee / 1000` (DAO parameter, per mille, default 0, range 0 to 50).
  4. `balance -= amount`; `devBalance += fee` (`DevBalanceReplenishment`, source `FINPRO_DEPOSIT`).
  5. Transfer `amount - fee` USDT to the product, then `depositFromDiamond(userId, positionId, amount - fee, sponsor)`.
  6. `Payment(userId, FINPRO_DEPOSIT, positionId, productId, amount, fee, 0, product)`.

  A revert in the product reverts the whole call. The income limit is untouched.
- `setFinProLedger(ledger)` (`SECURED_ROLE`, non-zero) and `setFinProProduct(productId, product)` (`SECURED_ROLE`; 0
  closes deposits from the balance; no other check) emit `AddressUpdated`.

`TestingFacet.lowerOwnLimit` also emits `FinProLimitConsumed` (batch id 0). That facet is not part of the
mainnet facet set.

### 6.8 Actors and roles

All roles live in the AdminContract (`contracts/AdminContract.sol`, OpenZeppelin `AccessControlEnumerable`). Every
FinPro contract asks the diamond for it on each check (`getContracts().adminContract`), so FinPro follows the
diamond's AdminContract. `CardsPaymasterRWA` and `FinPro.sol` hold a fixed AdminContract address instead. The admin
of the FinPro roles and of `SECURED_ROLE` is `DEFAULT_ADMIN_ROLE`; the admin of `ADMIN_ROLE` and `SIGNER_ROLE` is
`SECURED_ROLE`.

| Actor | Intended holder | Can do |
|---|---|---|
| User | diamond account | Consent; sign-gated actions in FinCoreInvestV2, FinLedger, FinClaim, `depositToFinPro`; `sweep` |
| `FINCORE_SIGNER_ROLE` | backend key | Signs `Join` and `Deposit` for FinCoreInvest / FinCoreInvestV2 |
| `FINPRO_SIGNER_ROLE` | backend key | Signs FinLedger user actions and FinClaim claims |
| `SIGNER_ROLE` | diamond backend key | Signs `FinProDeposit` in the diamond; signs CardsPaymasterRWA claims |
| `FINPRO_RELAYER_ROLE` | backend sender | `recordBatch`, `compoundMarketing`, `recordPassiveCompound`, `closePositions`, `FinClaim.fund` |
| `FINPRO_ADMIN_ROLE` | multisig | FinLedger pause, caps, product and claim contracts; FinClaim reserve; all FinParams setters |
| `FINCORE_ADMIN_ROLE` | multisig | `FinCoreInvestV2.withdrawFunds` |
| `SECURED_ROLE` | multisig | `FinTree.setWriter`, `transferTreeWriter`, diamond `setFinProLedger`, `setFinProProduct` |
| `ADMIN_ROLE` | platform admin | `FinTree.setActive` |
| DAO | DAO contract | Diamond signature verification switch (affects `depositToFinPro`) |
| ProductProxyAdmin owner | company multisig | Upgrades of the five FinPro proxies |
| FinLedger | contract | The only caller of `consumeLimitForFinPro`, the product hooks and `createRequest` |
| Diamond | contract | The only caller of `depositFromDiamond`; receives swept requests |

### 6.9 CardsPaymasterRWA

A payout pool for card payments, kept in `contracts/products/` but with no link to the FinPro contracts or the
diamond. Not upgradeable; `adminContract` and `paymentToken` are immutable.

- `deposit` (`CARDS_ADMIN_ROLE`) pulls tokens, `claimReserve += amount`.
- `claim(amount, deadline, nonce, signature)`: `SIGNER_ROLE` signature over `Claim(sender, amount, deadline,
  nonce)`; the digest and the `nonce` (a backend payment id, unique across all users) are each single-use; paid from
  `claimReserve`.
- `withdrawPayment` (`CARDS_ADMIN_ROLE`): capped per transaction and per 24-hour window (defaults 10,000 and 100,000
  whole tokens; the window starts at the first withdrawal after the previous one ran out). It takes the surplus above
  `claimReserve` first, then the reserve.
- `setWithdrawLimits` and `withdrawToken` (any ERC-20, no limits, same surplus-first rule) need `SECURED_CARDS_ROLE`.

### 6.10 FinPro.sol and FinProNFT (older product)

`FinPro` is an older, self-contained investment product with its own roles (`FINFLOW_MAIN_ADMIN_ROLE`,
`FINFLOW_ADMIN_ROLE`, `FINFLOW_CLAIMER_ROLE`, `SECURED_ROLE`, `SIGNER_ROLE`), a sanctions list check on `createNFT`, a
claim reserve, per-token request cooldowns, auto-reinvest locks and refunds. Each deposit mints a soulbound
`FinProNFT`; FinPro deploys the NFT contract in its constructor and owns it (mint, burn, `forceTransfer`). It does
not interact with FinTree, FinParams, FinLedger, FinClaim, FinCoreInvestV2 or the diamond.

### 6.11 Money flows

Where USDT sits:

| Place | What it is | Goes out by |
|---|---|---|
| `FinCoreInvestV2` (`balance`) | Deposits from wallets and from the diamond | `withdrawFunds` (`FINCORE_ADMIN_ROLE`) |
| `FinClaim` (`reserve`) | Admin top-ups not yet given to requests | `fund` (earmarks into `outstanding`), `withdrawReserve` |
| `FinClaim` (`outstanding`) | Funded, unclaimed requests | `claim` to the user, `sweep` to the diamond |
| Diamond | User `balance`, `devBalance`, token reserve balance | FinPro touches the three as below |

FinLedger, FinParams, FinTree and FinCoreInvest hold no tokens.

1. **Deposit from a wallet**: user to `FinCoreInvestV2` (`safeTransferFrom`).
2. **Deposit from the diamond balance**: the user's diamond `balance` drops by `amount`; `fee` stays in the diamond as
   `devBalance`; `amount - fee` goes to the product contract.
3. **Marketing credit**: the user's diamond limit drops by `payed`; FinLedger credits `payed` to `balances`. No tokens.
4. **Reinvest and compound** (marketing and passive): FinLedger debits the balance or grows `passiveUsed`; the product
   returns a position id. No tokens; the body grows only in the backend's books.
5. **Withdrawal** (marketing, passive, refunded body): a FinClaim request (no tokens), then `fund` earmarks the reserve,
   then `claim` pays the user's current wallet, or `sweep` sends an expired request to the diamond token reserve.
6. **Reserve**: `FINPRO_ADMIN_ROLE` deposits into and withdraws from `reserve`.

No contract moves USDT from `FinCoreInvestV2` to `FinClaim`. Every marketing, passive or refund payout is backed by
what the admin deposits into FinClaim. Reinvested and compounded amounts never enter `FinCoreInvestV2` as tokens.

### 6.12 Positions

- **Ids**: per product contract, sequential from 1 (`nextPositionId`); `positionId = 0` in any call means "open a new
  one". `positionsOf(userId, cursor, limit)` lists a user's positions in opening order.
- **Open**: `deposit` and `depositFromDiamond` with 0, `reinvest` and `reinvestPassive` with 0, compound rows with 0.
  An active NFT is required. The product emits `PositionOpened(userId, positionId, paramsVersion)` before FinLedger's
  event, which then carries the new id.
- **Top up**: the target must be the user's own `OPEN` position (`NotPositionOwner`, `WrongPositionStatus`). Fresh
  money (`deposit`, `depositFromDiamond`) also needs an active NFT; reinvest and compound into an open position go on
  after the NFT expires.
- **Body**: not stored. The backend sums `Deposited`, `Reinvested`, `MarketingCompounded.compounded`,
  `PassiveReinvested` and `PassiveCompounded.compounded` per position.
- **Close**: `FinLedger.closePositions` (relayer, once the backend finds the earn cap reached): `OPEN` becomes
  `CLOSED`, others are skipped, an unknown id reverts. A closed position takes no money.
- **Refund**: an own `OPEN` or `CLOSED` position becomes `REFUNDED`, once; the signed amount goes to a `BODY`
  request. `REFUNDED` is final.
- **Auto compound, marketing**: `autoCompound[userId][productId]`. While on, `requestWithdraw` reverts. The relayer
  sends `compoundMarketing(productId, entries, batchId)` with `CompoundEntry {userId, positionId, amount}` rows,
  `userId` strictly ascending, one product per batch, under the same batch id registry as `recordBatch`. Per row:
  flag off gives 0; otherwise `min(amount, balance)`; a target that takes no money (own position not `OPEN`, or 0 with
  an expired NFT) emits `CompoundSkipped` and gives 0; a foreign or unknown target in a row that compounds reverts the
  batch. No daily caps (the marketing passed them when credited).
- **Auto compound, passive**: `passiveCompound[userId][productId]` (bps). `recordPassiveCompound` rows as above;
  percent 0 gives 0; the percent is not applied to the amount, the backend computes it; the amount is cut by the
  daily caps (user and total), and the compounded amount is added to `passiveUsed`. Passive withdrawal stays allowed
  while the compound is on.

### 6.13 Signatures

| Contract | EIP-712 domain (name, version) | Signer role | Types |
|---|---|---|---|
| `FinCoreInvest` | `FinCoreInvest`, `1` | `FINCORE_SIGNER_ROLE` | `Join(address sender,address sponsor,uint256 deadline)` |
| `FinCoreInvestV2` | `FinCoreInvest`, `2` | `FINCORE_SIGNER_ROLE` | `Join(...)` as above; `Deposit(address sender,uint256 positionId,uint256 amount,address sponsor,uint256 deadline)` |
| `FinLedger` | `FinLedger`, `1` | `FINPRO_SIGNER_ROLE` | `Reinvest(address sender,uint32 productId,uint256 positionId,uint256 amount,uint256 deadline)`; `SetAutoCompound(address sender,uint32 productId,bool enabled,uint256 deadline)`; `RequestWithdraw(address sender,uint32 productId,uint256 amount,uint256 deadline)`; `RequestPassiveWithdraw(address sender,uint64 userId,uint32 productId,uint256 amount,uint256 expectedUsed,uint256 deadline)`; `ReinvestPassive(address sender,uint64 userId,uint32 productId,uint256 positionId,uint256 amount,uint256 expectedUsed,uint256 deadline)`; `SetPassiveCompound(address sender,uint32 productId,uint16 percent,uint256 deadline)`; `RequestRefund(address sender,uint32 productId,uint256 positionId,uint256 amount,uint256 deadline)` |
| `FinClaim` | `FinClaim`, `1` | `FINPRO_SIGNER_ROLE` | `Claim(address sender,uint256[] requestIds,uint256 deadline)` |
| Diamond | `Marketing`, version from `DiamondInit` | `SIGNER_ROLE` | `FinProDeposit(address sender,uint32 productId,uint256 positionId,uint256 amount,address sponsor,uint256 deadline)` |
| `CardsPaymasterRWA` | `CardsPaymasterRWA`, `1` | `SIGNER_ROLE` | `Claim(address sender,uint256 amount,uint256 deadline,uint256 nonce)` |

Common rules: `sender` is `msg.sender`; `deadline` is inclusive; each contract keeps a registry of used EIP-712
digests, so a signature works once (a repeated identical action needs another `deadline`); there is no nonce except
in CardsPaymasterRWA; the signer must hold the role at execution time, so revoking the role voids unused signatures.
A revert later in the call also undoes the "used" mark.

### 6.14 Trust boundary

What each contract trusts:

| Contract | Trusts | For |
|---|---|---|
| Diamond (`FinProFacet`) | FinLedger only | Lowering any consenting user's limit, up to the limit, with no cap of its own |
| Diamond | `products[productId]` | Receiving USDT and booking it |
| `FinLedger` | relayer | `maximumCredit` and weights of rows, compound amounts, which positions to close |
| `FinLedger` | `FINPRO_SIGNER_ROLE` | Amounts of passive withdrawals and reinvests, refund amounts, targets |
| `FinLedger` | diamond | `payed` (checked to be at most `requested`), user ids, NFT status |
| Products, `FinClaim` | FinLedger only | Position hooks; request amounts and kinds |
| `FinCoreInvestV2` | diamond | `depositFromDiamond` amounts (tokens sent before the call) |
| `FinClaim` | relayer | Which pending requests to fund (it cannot move tokens) |
| `FinTree` | writers | Placing any user id under any sponsor in the tree |

Computed off chain by the backend: the tree distribution (Direct, levels, depth tiers, Matching Bonus, compression),
the snapshot it uses, earn caps and `maximumCredit`, passive accrual and the amount available, position bodies,
refund eligibility, locks and amounts, compound amounts (from the percent), which positions to close, which requests
to fund, entry rules, sanctions and bans (the ban flag is checked only by `depositToFinPro`).

Enforced on chain: role checks; single-use, deadline-bound signatures tied to the caller and every argument; unique
batch ids shared by the three FinLedger batches; rows strictly ascending by `userId` (one row per user per batch);
connected, distinct products per row; daily caps per user and in total; pause; the NFT limit, consent and an active
NFT in the diamond; marketing balances that never go negative; `expectedUsed` against `passiveUsed`; position
ownership and status; one refund per position; an active NFT for new positions and fresh money; reserve accounting
and the 365-day claim window in FinClaim.

### 6.15 Daily caps and pause

Two caps, per user and in total, over UTC days, shared by marketing credit (`recordBatch`, by `payed`), passive
(`requestPassiveWithdraw`, `reinvestPassive`, `recordPassiveCompound`) and refunds (`requestRefund`). Batches cut a
row to what is left; signed actions revert with `DailyCapExceeded` unless the whole amount fits. `compoundMarketing`,
`reinvest` and `requestWithdraw` do not spend caps. A new day resets the spend lazily. `dailyLeft(userId)` returns what
is left.

`FinLedger.setPaused(true)` blocks `recordBatch`, `compoundMarketing`, `recordPassiveCompound`, `closePositions`,
`requestPassiveWithdraw`, `reinvestPassive`, `requestRefund`. It does not block `reinvest`, `requestWithdraw`,
`setAutoCompound`, `setPassiveCompound`, the admin setters, or anything in FinClaim, FinCoreInvestV2 or the diamond.
Other brakes: `FinTree.setActive(false)` stops placements (joins and first deposits); `setFinProProduct(id, 0)` stops
deposits from the diamond balance; revoking a signer or relayer role stops what it gates; a user's `revokeFinPro`
stops spending of that user's limit.

### 6.16 Upgradeability and storage

The five proxies are OpenZeppelin `TransparentUpgradeableProxy` as shipped with hardhat-deploy, administered by a
`ProxyAdmin` deployed as `ProductProxyAdmin`, separate from the diamond's `DefaultProxyAdmin`. Implementations call
`_disableInitializers()` in the constructor and are initialized once through the proxy. OpenZeppelin 5.x
`Initializable` and `EIP712Upgradeable` keep their own ERC-7201 namespaces. Each contract has `version()`.

| Contract | Namespace | Slot |
|---|---|---|
| `FinTree` | `rwa.storage.FinTree` | `0x26647159a444fc742dee9ad5c2d998a37197acfcbe0488ccbe2783efa94db000` |
| `FinParams` | `rwa.storage.FinParams` | `0x39f95ec5caf57fec290d6ccbbbbf4492271ad8a611fc2f41aa9861738671c400` |
| `FinLedger` | `rwa.storage.FinLedger` | `0x56b0da67420957903af8539ede698eb77e5864f4bfa4d2b58ec5dfee09108700` |
| `FinClaim` | `rwa.storage.FinClaim` | `0x8b28ff5dbed2254510bb8da87b24d000f66d057d930a58987c6df53c73cdf000` |
| `FinCoreInvestV2` | `rwa.storage.FinCoreInvest` | `0x42722b4d1d7c2a7db04977732fa429ea2f72683c11cff3ab2a2e1a9e5cc84700` |
| Diamond `FinProFacet` | `keccak256("diamond.standard.finpro.storage")` (not the ERC-7201 formula) | `0xb85a86d6d68f494d1ad9a30d67e2b0a0dc52651c547551b9cd2a3bcd206fef36` |

The slots match the ERC-7201 formula in the comments. Links fixed at initialization, with no setter: `diamond`
everywhere; `FinClaim.ledger` and `paymentToken`; `FinCoreInvestV2.tree`, `paymentToken`, `params`, `ledger`,
`productId`. `FinLedger.claim` is set once. Replacing FinLedger therefore needs `setFinProLedger` in the diamond and
upgrades of FinClaim and each product. `FinCoreInvest`, `CardsPaymasterRWA`, `FinPro` and `FinProNFT` are not
upgradeable.

### 6.17 Access control

| Function | Caller | Other gates |
|---|---|---|
| `FinTree.initialize` | anyone, once (proxy deploy) | diamond, writer non-zero; root is a diamond user |
| `FinTree.register`, `registerById` | writer | tree active; user new; sponsor in tree |
| `FinTree.transferWriter` | writer | new writer is a contract, not yet a writer |
| `FinTree.setWriter` | `SECURED_ROLE` | non-zero address |
| `FinTree.setActive` | `ADMIN_ROLE` | |
| `FinParams.initialize` | anyone, once | |
| `FinParams.setPercents`, `setMatchingPercent`, `setDepthTiers`, `setCompany`, `setProduct` | `FINPRO_ADMIN_ROLE` | validation in 4.3 |
| `FinLedger.initialize` | anyone, once | |
| `FinLedger.recordBatch`, `compoundMarketing`, `recordPassiveCompound` | `FINPRO_RELAYER_ROLE` | not paused, new batch id, sorted rows, connected product(s) |
| `FinLedger.closePositions` | `FINPRO_RELAYER_ROLE` | not paused, connected product |
| `FinLedger.reinvest`, `requestWithdraw` | diamond user | `FINPRO_SIGNER_ROLE` signature; balance; `requestWithdraw`: claim set, auto compound off |
| `FinLedger.setAutoCompound`, `setPassiveCompound` | diamond user | `FINPRO_SIGNER_ROLE` signature; connected product |
| `FinLedger.requestPassiveWithdraw`, `reinvestPassive` | diamond user | signature; not paused; `expectedUsed`; daily caps |
| `FinLedger.requestRefund` | diamond user | signature; not paused; daily caps; own position not refunded |
| `FinLedger.setPaused`, `setDailyCaps`, `setProductContract`, `setClaim` | `FINPRO_ADMIN_ROLE` | `setClaim` once |
| `FinClaim.initialize` | anyone, once | |
| `FinClaim.createRequest` | FinLedger | amount non-zero |
| `FinClaim.deposit`, `withdrawReserve` | `FINPRO_ADMIN_ROLE` | `withdrawReserve` up to `reserve` |
| `FinClaim.fund` | `FINPRO_RELAYER_ROLE` | all `PENDING`; reserve suffices |
| `FinClaim.claim` | request owner | `FINPRO_SIGNER_ROLE` signature; `FUNDED`; not expired |
| `FinClaim.sweep` | anyone | only `FUNDED` and expired requests are taken |
| `FinCoreInvest.join` | diamond user with an NFT | `FINCORE_SIGNER_ROLE` signature; tree rules |
| `FinCoreInvest.transferTreeWriter` | `SECURED_ROLE` | it is the current writer |
| `FinCoreInvestV2.initialize` | anyone, once | |
| `FinCoreInvestV2.join`, `deposit` | diamond user | `FINCORE_SIGNER_ROLE` signature; active NFT; tree rules; target position |
| `FinCoreInvestV2.depositFromDiamond` | diamond | as `deposit`, no signature |
| `FinCoreInvestV2.reinvestInto`, `closePositions`, `refund` | FinLedger | position rules |
| `FinCoreInvestV2.withdrawFunds` | `FINCORE_ADMIN_ROLE` | up to `balance` |
| `FinCoreInvestV2.transferTreeWriter` | `SECURED_ROLE` | it is the current writer |
| `FinProFacet.consumeLimitForFinPro` | FinLedger (`FinProStorage.ledger`) | equal array lengths |
| `FinProFacet.approveFinPro`, `revokeFinPro` | diamond user, for itself | |
| `FinProFacet.depositToFinPro` | diamond user | not banned; `msg.value == txFee`; `SIGNER_ROLE` signature (if verification on); nonReentrant; registered product; balance |
| `FinProFacet.setFinProLedger`, `setFinProProduct` | `SECURED_ROLE` | ledger non-zero |
| `CardsPaymasterRWA.deposit`, `withdrawPayment` | `CARDS_ADMIN_ROLE` | `withdrawPayment`: per-transaction and window limits |
| `CardsPaymasterRWA.claim` | anyone | `SIGNER_ROLE` signature; unused nonce; reserve suffices |
| `CardsPaymasterRWA.setWithdrawLimits`, `withdrawToken` | `SECURED_CARDS_ROLE` | `setWithdrawLimits`: daily limit at least the per-transaction limit; `withdrawToken`: no limits |

### 6.18 Invariants and edge cases

Invariants:

- Within one `recordBatch`, for every row the diamond limit decrease equals `payed`, and FinLedger credits exactly
  `payed`, split so the parts add up to it. Hence `BatchRecorded.totalPayed` = sum of `FinProLimitConsumed.payed`
  with that batch id = sum of `MarketingRecorded.amount` of the batch.
- Every limit decrease through `consumeLimitForFinPro` comes from a FinLedger batch with a recorded credit, since only
  `ledger` can call it and FinLedger reverts unless every row's `payed` is at most its `requested`.
- `balances[u][p] <= credited[u][p]`; the sum of `credited[u][p]` over users is `creditedByProduct[p]`.
- `passiveUsed` never decreases and changes only by the amounts in `requestPassiveWithdraw`, `reinvestPassive` and
  `recordPassiveCompound`.
- Daily spend stays within the caps, except after an admin lowers a cap during a day; then the rest of that day is 0.
- A batch id is used at most once across `recordBatch`, `compoundMarketing` and `recordPassiveCompound`.
- FinClaim: token balance >= `reserve + outstanding`; `outstanding` is the sum of `FUNDED` request amounts; only
  FinLedger creates requests.
- FinCoreInvestV2: token balance >= `balance`; a position's owner never changes; status moves only `OPEN -> CLOSED
  -> REFUNDED` or `OPEN -> REFUNDED`.
- FinTree: a user is placed once and never moves; `subtreeSize` of a node is its number of descendants.

Edge cases:

- Rows strictly ascending by `userId` keep one row per user per batch, so a user's cap reservation and limit spend
  cannot be counted twice. A duplicate or unsorted row reverts the batch (`EntriesNotSorted`).
- In compound batches, the target is checked only in rows that actually compound: a row skipped for the flag or a
  zero percent never reverts the batch, even with a foreign target.
- A signed passive action fails with `PassiveUsedChanged` if any passive moved after signing, and a signed passive or
  refund action fails with `DailyCapExceeded` if a batch used the cap first.
- `requestRefund` checks neither the amount against a body nor any lock; it accepts a `CLOSED` position.
- Marketing and passive signatures bind the caller's address; the passive ones also bind `userId`. FinClaim pays the
  current wallet of the request's user id.
- An expired NFT: the diamond spends nothing in `recordBatch`; new positions and fresh money revert; reinvest and
  compound into an open position continue.
- `depositToFinPro`: a refusing product reverts the whole call, so the diamond balance is unchanged; `amount - fee` is
  never 0 for a non-zero amount, since the fee is at most 5%.
- `recordBatch` emits `MarketingRecorded` for zero parts too, and `RecipientRecorded` for rows that got 0.

## 7. Roles, upgradeability and operations

### 7.1 Actors and roles

#### Role registry

All roles live in one `AdminContract`. There are two ways contracts look it up:

- **Through the diamond.** The diamond (`Modifiers.onlyRole`, `LibSignatureLogic`), TokenReserveV2, DepositTRv2, FinTree, FinParams, FinLedger, FinClaim, FinCoreInvestV2, FinCoreInvest, DAO, GovToken, TokenReserve v1 and DepositTR v1 read it through `ViewFacet.getContracts().adminContract`. Pointing the diamond at another AdminContract moves all of them at once.
- **Immutable address.** `FinPro.sol`, `CardsPaymasterRWA.sol` and `CheckerAML.sol` keep it as an immutable set in the constructor.

The registry hierarchy:

- `DEFAULT_ADMIN_ROLE` administers `SECURED_ROLE` and every role that has no explicit admin, which covers all `FINPRO_*`, `FINCORE_*`, `DA_*`, `RAFFLE_*`, `FINFLOW_*` and `CARDS_*` roles.
- `SECURED_ROLE` administers `ADMIN_ROLE`, `SERVICE_ROLE`, `SIGNER_ROLE` and `MINTER_ROLE`.

`utils/roles.ts` lists every role, and `test/Roles.ts` fails when that list and the contracts disagree.

| Role | Checked in | Intended holder | Can do |
|---|---|---|---|
| `DEFAULT_ADMIN_ROLE` | No function | multisig | Grant and revoke `SECURED_ROLE` and all product roles |
| `SECURED_ROLE` | Diamond: `setFinProLedger`, `setFinProProduct`, `setAmlChecker`, `setRaffleConfig`. Also `DAO.claimInactive`, `FinTree.setWriter`, `FinCoreInvest(V2).transferTreeWriter`, `FinPro.transferOwnership`, `FinPro.withdrawClaimReserve`, `CheckerAML.setPaymentToken`, `CheckerAML.setRecipient` | multisig | Choose who spends limits (FinLedger) and which contracts receive deposits from balances; set the raffle configuration and VRF wrapper; set the check revenue wallet; move inactive voters' GovToken; set tree writers; grant `ADMIN`, `SERVICE`, `SIGNER`, `MINTER` |
| `ADMIN_ROLE` | Diamond: `setTxFee`, `transferAmb`, `addGiftNFT`, `changeGiftNFT`, `reduceLimit`, `chargeSaleLimit`. Also `FinTree.setActive`, `GovToken.setAllowedSender`, `DepositTR.setInterval` | admin panel. The deploy scripts also grant it to TokenReserveV2 (for `chargeSaleLimit`) and to TokenReserve v1 | Set the tx fee within the DAO range; add or change Gift NFT types within ranges; credit users from the caller's USDT up to their income limit; open or close FinTree registration; allow GovToken senders |
| `MINTER_ROLE` | `mintGiftNFT`, `mintAmb` | admin panel | Mint Gift NFTs (within supply) and Ambassador NFTs |
| `SERVICE_ROLE` | `ServiceFacet` (`claimFreezes`, `depositToUser`, `burnVoucher`, `withdrawAccumulative`, `autoRenewExpired`, `emitUserIds`); `DAO.execute`; TokenReserve v1 `deposit`/`autosell`; `DepositTR.deposit` | backend relayer. The deploy scripts also grant it to TokenReserveV2 (for `depositToUser`), to the diamond and to TokenReserve v1 | Run the diamond keeper batches; execute DAO proposals that succeeded |
| `SIGNER_ROLE` | `LibSignatureLogic.verify` (12 diamond actions, see 7.3); FinPro.sol signatures; `CardsPaymasterRWA.claim` | backend signer key | Authorize signed user actions |
| `FINPRO_ADMIN_ROLE` | FinParams `setPercents`, `setMatchingPercent`, `setDepthTiers`, `setCompany`, `setProduct`. FinLedger `setPaused`, `setDailyCaps`, `setProductContract`, `setClaim` (once). FinClaim `deposit`, `withdrawReserve` | multisig | FinPro parameters; pause; caps; top up and withdraw the un-earmarked reserve |
| `FINPRO_RELAYER_ROLE` | FinLedger `recordBatch`, `compoundMarketing`, `recordPassiveCompound`, `closePositions`; `FinClaim.fund` | backend relayer | Spend consenting users' limits and credit marketing (within daily caps); compound; earmark the reserve for requests |
| `FINPRO_SIGNER_ROLE` | FinLedger user actions (`reinvest`, `setAutoCompound`, `requestWithdraw`, `requestPassiveWithdraw`, `reinvestPassive`, `setPassiveCompound`, `requestRefund`); `FinClaim.claim` | backend signer key | Authorize FinPro user actions and their amounts |
| `FINCORE_ADMIN_ROLE` | `FinCoreInvestV2.withdrawFunds` | multisig | Send product deposits to any recipient (the strategy) |
| `FINCORE_SIGNER_ROLE` | `FinCoreInvest.join`; `FinCoreInvestV2.join`, `deposit` | backend signer key | Authorize tree entry and direct deposits |
| `DA_ADMIN_ROLE` | `TokenReserveV2.setSwitches`; `DepositTRv2.setPercent`, `setInterval` | admin panel | Open or close new DA purchases and autobuy; set the pour percent (3-100%) and interval (1-30 days) |
| `DA_SERVICE_ROLE` | `TokenReserveV2.tick`, `autosell`; `DepositTRv2.pour` | backend relayer | Process slots, run due auto-sale stages, run regular pours |
| `RAFFLE_ADMIN_ROLE` | `pauseRaffles`, `unpauseRaffles` | admin panel | Pause every raffle action except the VRF answer |
| `RAFFLE_SERVICE_ROLE` | `commitRaffle`; `replaceRaffleWinner` with reason `CONDITIONS` | backend relayer | Write the participant Merkle root and pay the VRF request; replace a winner who fails the conditions |
| `FINFLOW_MAIN_ADMIN_ROLE` | FinPro.sol `setBaseURL`, `sweepExpiredClaims`, `extendExpiredClaims` | admin key | Pay expired claims to any recipient; extend claims |
| `FINFLOW_ADMIN_ROLE` | `FinPro.deposit` | admin key | Top up the claim reserve |
| `FINFLOW_CLAIMER_ROLE` | `FinPro.withdraw` | admin key | Withdraw the product's withdrawable balance to any address |
| `CARDS_ADMIN_ROLE` | CardsPaymasterRWA `deposit`, `withdrawPayment` | admin key | Top up; withdraw within per-transaction and 24-hour caps |
| `SECURED_CARDS_ROLE` | CardsPaymasterRWA `setWithdrawLimits`, `withdrawToken` | multisig | Set the caps; withdraw any token with no cap |

`USDT.sol` (a test mock) has its own `AccessControl`, and it does not check any of its roles.

#### Authorities that are not roles

| Authority | Where | Who | Can do |
|---|---|---|---|
| Diamond owner | `DiamondCutFacet.diamondCut`, `OwnershipFacet.transferOwnership` (`LibDiamond.enforceIsContractOwner`) | DAO contract (see 7.2) | Any code change, any delegatecall initializer, ownership transfer |
| `onlyDAO` / `onlyDao` | `DaoFacet`; ParametersFacet `applyParameterUpdates`, `changeNFT`, `setDisabledStatus`, `setFarmingPeriods`, `setTxFeeRanges`; TokenReserveV2 `setLoans`, `setPromo`; `GovToken.forceTokenTransfer`; FinPro.sol `transferNFT`, `setDAO` (FinPro keeps its own DAO address) | DAO contract (`ViewFacet.getDaoAddress`) | See 7.4 |
| `onlyGovernance` | DAO `diamondCut`, `upgradeProxy`, `upgradeProxyAndCall` | the DAO itself, through a proposal | Cut the diamond; upgrade proxies whose ProxyAdmin the DAO owns |
| Holder (`ms.holder`) | `AdminFacet.claim`, `trancheToNode`, `changeHolder` (`onlyHolder`); `DepositTRv2.pourByHolder`; `DepositTRv2.deposit` with source `HOLDER` | company multisig | Withdraw the dev and Token Reserve balances to itself; send Token Reserve money to the DA node; pour counted node money with no cap. Every `payFee` call (diamond and pool) forwards its native `txFee` to the holder |
| `onlySelf` | `AccountFacet.createUser`, ResolverFacet `process*` | the diamond calling itself | Internal steps of purchases |
| `onlyTokenReserve` | `PaymentFacet.takePayment` | current DA pool | Move a user's balance to the pool |
| `onlyDiamond` | TokenReserveV2 `newLimit`, `markNewLimit`, `changeWallet`; NFT and voucher contracts; TokenReserve v1; `FinCoreInvestV2.depositFromDiamond` | diamond | Start DA cycles, move DA on a wallet change, mint and move NFTs, credit product deposits |
| FinLedger address | `FinProFacet.consumeLimitForFinPro`; `FinClaim.createRequest`; FinCoreInvestV2 `reinvestInto`, `closePositions`, `refund` (`onlyLedger`) | FinLedger proxy | Spend limits; create payout requests; position hooks |
| Node / pool sources | `TokenReserveV2.addLiquidity` (node only). `DepositTRv2.deposit`: diamond for `TRANCHE`/`REQUEST_PAYMENT`, pool for `LOAN_FEE`/`SALE_OVER_LIMIT`/`UNCLAIMED`, holder for `HOLDER` | contracts | Move counted USDT |
| FinTree writers | `register`, `registerById` (`onlyWriter`); `transferWriter` | product contracts | Place users in the FinPro tree |
| VRF wrapper | `RaffleFacet.rawFulfillRandomWords` | `Config.vrfWrapper` | Deliver randomness |
| FinProNFT owner | `mint`, `burn`, `forceTransfer`, `setBaseURL` (`onlyOwner`) | FinPro.sol | Manage position NFTs |
| Proxy admins | ProxyAdmin `upgrade`/`upgradeAndCall` | see 7.2 | Replace any proxied implementation |

### 7.2 Upgradeability

#### Diamond

Only the owner can call `diamondCut` (`LibDiamond.enforceIsContractOwner`). The `_init` contract then runs by delegatecall with `_calldata` in the diamond's context.

After deployment, ownership of the diamond is transferred to the DAO contract. From then on a cut goes through a DAO proposal that calls `DAO.diamondCut`:

- The proposal needs a quorum of half the GovToken supply.
- It succeeds early once the for-votes exceed half the supply.
- The voting period on mainnet is 7 days.
- `DAO.execute` requires `SERVICE_ROLE`, so only the backend relayer can submit execution.

Parameter changes go through `onlyDAO` setters in the same way.

The DA v2 upgrade replaces the facet set in one cut. It adds selectors that are new, replaces selectors whose code changed, and removes every selector that no current facet serves, except `diamondCut`. This drops FarmingFacet, the removed AdminFacet and ViewFacet functions, and old selectors of changed signatures. `TestingFacet` is not part of the mainnet facet set.

The facets read parameters by key only, so the cut must carry `UpgradeInit_DAv2`. Without it every percent and fee reads 0. The upgrade was rehearsed on a fork of BSC mainnet: every parameter and range reads the same before and after it.

| Initializer | What it does | Guards |
|---|---|---|
| `DiamondInit` | New diamond only: sets ERC-165 ids, the EIP-712 domain (`Marketing`, version, chain id, diamond), linked contracts, `signatureVerify = true`, holder, tx fee and tree root (id 1, a placeholder level-0 NFT, `maxDepth` 22), NFT parameters and ranges. Grants the pool an unlimited USDT allowance | none (one-time use by deployment) |
| `UpgradeInit_AddSanctions` | Stores the sanctions list under `SANCTIONS_CONTRACT` in `additionalContracts` (the diamond no longer reads it) | expected owner and DAO |
| `UpgradeInit_DAv2` | Sets `DA_NODE` and the new pool; revokes the old pool's USDT allowance (the new pool gets none); `migrate()` copies the legacy parameter struct into the key store and checks the sums; `initDa()` writes the DA parameters, fees and DAO ranges; sets NFT price and limit upper bounds; sets legacy DA prices per level | expected owner and DAO; non-zero node and pool; the pool's `contracts()` must name this diamond, this node and the diamond's payment token, and the node's `diamond()` this diamond. `migrate()` skips when the store is already filled |
| `UpgradeInit_Membership` | NFT terms and DAO ranges, and legacy expiry dates for NFTs without their own term. It must follow `UpgradeInit_DAv2`, otherwise purchases revert with `NoMembershipTerm` | Reverts `MembershipAlreadyInitialized`; on chain id 56 only 1095/365 days with 365-1825-day ranges pass |
| `UpgradeInit_DaSaleFees`, `UpgradeInit_DaBuyFeeRange`, `UpgradeInit_DaLoanFee`, `UpgradeInit_FinProDepositFee` | Rewrite one fee and/or its range on a diamond whose `UpgradeInit_DAv2` wrote older values. `UpgradeInit_DAv2` already writes the same values | Revert if DA parameters are not initialized; idempotent |
| `UpgradeInit_DaPool` | Points the diamond at a new TokenReserveV2 proxy (the old pool keeps its state). NatSpec: intended for test networks only | Expected owner, current pool, new pool's `contracts()` must name this diamond and its node |
| `UpgradeInit_NftBaseUrl` | Sets the metadata base URL of the regular, ambassador, gift and voucher NFTs to `https://api.rwanftfi.com/v1/nft/info-blockchain/<Base\|Ambassador\|Gift\|Voucher>` (the mainnet NFTs were deployed with `lab.rwanftfi.com`); the NFTs accept `setBaseURL` only from the diamond, and no facet calls it | Skips an NFT address the diamond does not hold; idempotent |

Follow-up initializers run as cuts with an empty facet list (`diamondCut([], init, data)`).

#### Transparent proxies

All proxies are hardhat-deploy's bundled OZ 4.x `TransparentUpgradeableProxy` (it has `upgradeTo`, and `upgradeToAndCall` with a forced call). Each is controlled by an external hardhat-deploy `ProxyAdmin` (`upgrade`, `upgradeAndCall`, `changeProxyAdmin`). `DAO.upgradeProxy` and `DAO.upgradeProxyAndCall` call `ProxyAdmin.upgradeAndCall`. Every implementation constructor calls `_disableInitializers()`.

| Proxy | ProxyAdmin owner on mainnet |
|---|---|
| TokenReserve v1 | DAO contract (`DefaultProxyAdmin`) |
| FinTree, FinParams, FinLedger, FinClaim, FinCoreInvestV2 | company multisig (`ProductProxyAdmin`) |
| TokenReserveV2, DepositTRv2 | the deployer while the deployment is checked, then the DAO contract |

Implementation details:

- `TokenReserveV2.initialize` pulls the `predeposit` USDT from its caller. The deployer calls it right after the proxy deployment and then checks every stored value. `DepositTRv2` is initialized in its proxy deployment transaction.
- TokenReserveV2 links two external libraries and holds `reader` as an immutable. A new implementation is deployed together with its libraries and reader, and `TokenReserveV2Reader` changes only with the implementation.
- **Upgrades through the DAO.** The bundled proxy delegatecalls the new implementation even when the call data is empty (`upgradeToAndCall` forces the call). No implementation here has a `receive` function, and the fallback of TokenReserveV2 forwards to the reader, which has none either. `DAO.upgradeProxy`, which passes empty data, therefore reverts for these proxies, and with it the whole proposal. Upgrades use either a proposal action that calls `ProxyAdmin.upgrade(proxy, implementation)` directly (the DAO owns the ProxyAdmin, and `upgrade` makes no call into the implementation), or `DAO.upgradeProxyAndCall` with non-empty data, for example a reinitializer or a call to a view function of the new implementation.

The plain contracts have no upgrade path: AdminContract, DAO, GovToken, the NFT and voucher contracts, DepositTR v1, FinPro.sol with FinProNFT, FinCoreInvest, CardsPaymasterRWA and CheckerAML.

#### Storage patterns

- **Diamond storage**: one struct per area at `keccak256("diamond.standard.<area>.storage")`. The areas are `diamond` (in `LibDiamond`), `marketing`, `tree`, `resolver`, `parameters`, `farming`, `membership`, `finpro`, `aml`, `request` and `raffle`. Fields are only appended. `LibParametersStorage` keeps the legacy struct and adds `values`/`minParamValues`/`maxParamValues` maps keyed by `(ParameterField, index)`.
- **ERC-7201** namespaces: `rwa.storage.TokenReserveV2` (in `LibDaStorage`), `rwa.storage.DepositTRv2`, `rwa.storage.FinTree`, `rwa.storage.FinParams`, `rwa.storage.FinLedger`, `rwa.storage.FinClaim`, and `rwa.storage.FinCoreInvest` (used by FinCoreInvestV2). OZ 5 upgradeable bases (`ERC20Upgradeable`, `EIP712Upgradeable`, `Initializable`) use their own namespaces.
- **TokenReserve v1**: sequential state variables after the OZ upgradeable bases.

#### Storage layout guard

The guard has three parts:

- `contracts/diamond/StorageLayoutProbe.sol` is never deployed. It declares one state variable per diamond storage struct, plus `TokenReserveV2Storage`, so that solc emits each struct's layout.
- `scripts/upgrades/checkStorageLayout.ts` compiles the project and reads the probe's build-info. It then walks every struct reachable from the probe: fields, mapping values and array elements at any depth.
- It compares each struct field by field with the baselines in `storage-layout/<Struct>.json` and `storage-layout/nested/<Lib.Struct>.json`.

The check enforces these rules:

- **Rejected:** any change of an existing field's slot, offset, type, name or order, and any removal.
- **Array elements:** a struct stored as an array element must also keep its storage size.
- **Missing probe variable:** a baseline whose probe variable is missing fails the run.

Commands:

```
npx hardhat run scripts/upgrades/checkStorageLayout.ts                     # exit 1 on any incompatible change
UPDATE_BASELINE=1 npx hardhat run scripts/upgrades/checkStorageLayout.ts   # re-bless append-only changes
```

The baselines are re-blessed with each upgrade that deploys a new layout. DepositTRv2 and the FinPro proxies are not in the probe. Tests check them with `upgrades.validateImplementation` (`test/FinProMvp.ts`, `test/FinTree.ts`).

### 7.3 Off-chain dependencies

**Backend signer** (`SIGNER_ROLE`, EIP-712 domain `Marketing`) signs 12 diamond actions:

- `deposit`, `withdraw`, `transferAccumulative`
- `giftNFT`, `sendGiftBatch`, `transferVoucher`
- `sellBusiness`
- `payRequest`, `buyChecks`
- `depositToFinPro`
- `createRaffle`, `claimRafflePrize`

How the signatures work:

- Each digest is single-use (`_usedHashes`) and binds `msg.sender` and a `deadline`. There is no nonce.
- The FinPro contracts use separate keys (`FINPRO_SIGNER_ROLE`, `FINCORE_SIGNER_ROLE`) with their own used-digest registries.
- FinPro.sol and CardsPaymasterRWA use `SIGNER_ROLE` with a nonce.

**Backend relayer** sends:

- the diamond batches (`SERVICE_ROLE`);
- the DA keeper calls (`DA_SERVICE_ROLE`): `tick(k)` for each of the 144 slots of a DA day, `autosell`, and `DepositTRv2.pour`;
- the raffle commits (`RAFFLE_SERVICE_ROLE`);
- the FinPro batches and request funding (`FINPRO_RELAYER_ROLE`);
- DAO executions.

**Other external dependencies:**

- **Chainlink VRF v2.5 wrapper** with native payment: `commitRaffle` pays the request from `msg.value` and refunds the rest. Only `Config.vrfWrapper` may answer, and the wrapper can be changed only while no request is pending.
- **USDT** (BEP-20, 18 decimals on BSC) is the payment token everywhere. DA math (`E18`), `VOUCHER_MIN_VALUE` and `RequestFeeMin` assume 18 decimals.
- **CheckerAML revenue wallet**: `buyChecks` reads `ICheckerAML(checker).recipient()` at purchase time and sends the price there.
- **Sanctions list**: only `FinPro.createNFT` reads one (an immutable set in the constructor). The diamond keeps the `SANCTIONS_CONTRACT` entry but no longer checks it. FinCoreInvest relies on the backend's checks before signing.

| Area | If the backend stops | If it misbehaves |
|---|---|---|
| Diamond signer | Signed actions revert, including withdrawals from the diamond. Unsigned ones continue (purchases, upgrades, vouchers, gift activation, account settings, all DA pool actions). The DAO can turn verification off | It can sign any action for any caller who submits it. Withdrawals stay within the caller's balance. It sets the amounts of `payRequest`, `buyChecks` and `depositToFinPro`, and decides who may claim raffle prizes |
| `SERVICE_ROLE` batches | Expired freezes stay and the user's own purchase or `tryUnfreeze` can still release them. Expired NFTs renew only on the next accrual or a manual purchase. Expired vouchers stay unusable, and expired accumulative balances stay with the user. DAO proposals cannot be executed | `depositToUser` credits from the caller's own USDT. `claimFreezes` and `withdrawAccumulative` act only after expiry. `DAO.execute` runs only succeeded proposals |
| DA keeper | Slot purchases stop. Once a slot has more due purchase days than `maxCatchUpDays`, every action that catches it up reverts `SlotLagging`: `buy`, `enable`, `topUp`, `claimPromo` of its subscribed users, and also a manual NFT purchase, upgrade or rebuy in the diamond through `TokenReserveV2.newLimit`. Budget `withdraw`/`cancel`, `claim`, `sell`, `loan` and `repay` keep working. Auto-sale stages run on the user's own actions. Regular pours stop, and the holder can `pourByHolder` | `tick` and `autosell` take no amounts. A `pour` is capped by the percent, the interval and 20% of pool money |
| FinPro relayer | No marketing credits or compounds; requests stay unfunded, so FinPro payouts stop | It chooses the batch amounts: it can spend consenting users' income limits up to the daily caps and credit them to those users' product balances. Funding comes only from the deposited reserve |
| FinPro signer | FinPro user actions, claims and FinCore direct deposits stop | It sets the passive and refund amounts, bounded by the daily caps and by funding |
| Raffle relayer | After `commitGrace` anyone can cancel, and prizes return through `reclaimRafflePrize` | It chooses the participant list (Merkle root) and the condition refusals. Winners come from the VRF seed |
| VRF | After `vrfTimeout` anyone can cancel. A late answer cancels the raffle | — |

### 7.4 Centralization and switches

Neither the diamond nor the DA pool has a global pause.

| Switch or power | Holder | Effect | Location |
|---|---|---|---|
| `signatureVerifyStatus(false)` | DAO | Every diamond-signed action runs without a signature check, including `withdraw` | `DaoFacet`, `LibSignatureLogic.verify` |
| `setBanStatus` | DAO | Reverts for an address without an account. A banned account fails every diamond entry point with `notBanned` and is skipped in sponsor, matching and tree payouts. In TokenReserveV2 a banned account takes no user action (`UserBanned`); its slot purchases, its auto-sale stages and the diamond's calls into the pool go on. It is not checked in `payRequest`, `reclaimRafflePrize`, `consumeLimitForFinPro`, FinLedger, FinClaim or FinCoreInvestV2 | `Modifiers.notBanned`, `LibMarketingLogic` |
| `changeWallet`, `setUserEarnLevels`, `setDAO` | DAO | Move an account with its NFT and DA to a new address; set a personal tree depth (0-22); replace the DAO address that the diamond, pool and GovToken read | `DaoFacet` |
| `applyParameterUpdates`, `changeNFT` | DAO | Each value must lie in its stored range. Only initializers write the ranges, and a key without a range is rejected. Percentage sums are checked | `LibParametersLogic` |
| `setDisabledStatus`, `setFarmingPeriods`, `setTxFeeRanges` | DAO | Close or reopen an NFT level; farming periods 50-500; tx fee range (no bounds) | `ParametersFacet` |
| `BusinessSale` parameter = 0 | DAO | `sellBusiness` reverts | `LibMarketingLogic.sellBusiness` |
| `setLoans`, `setPromo` | DAO | Stop or allow new DA loans (existing loans go on); add sequential promos per level | `TokenReserveV2` |
| `setSwitches(buy, autobuy)` | `DA_ADMIN_ROLE` | Close new purchases, promo claims, enabling and top-ups. Budgets already placed keep buying | `TokenReserveV2` |
| `setPercent`, `setInterval` | `DA_ADMIN_ROLE` | 30-1000 per mille, 1-30 days (constants, changed only by upgrade) | `DepositTRv2` |
| `pauseRaffles` | `RAFFLE_ADMIN_ROLE` | Everything except the VRF answer; paused time is excluded from raffle periods | `RaffleFacet` |
| `setRaffleConfig`, `setFinProLedger`, `setFinProProduct`, `setAmlChecker` | `SECURED_ROLE` | Raffle config; who spends limits; product 0 closes deposits; checker 0 closes check purchases | diamond facets |
| `setTxFee` | `ADMIN_ROLE` | Native fee per payable action, within the DAO range, paid to the holder | `AdminFacet` |
| FinLedger `setPaused`, `setDailyCaps` | `FINPRO_ADMIN_ROLE` | Pause batches, passive withdrawals and reinvests, refunds and position closing; per-user and total daily caps | `FinLedger` |
| Fund exits | various | Holder: `claim` dev and Token Reserve balances. `FINPRO_ADMIN_ROLE`: `FinClaim.withdrawReserve` (un-earmarked). `FINCORE_ADMIN_ROLE`: `withdrawFunds`. `FINFLOW_CLAIMER_ROLE`: `FinPro.withdraw`. `SECURED_ROLE`: `FinPro.withdrawClaimReserve`. `SECURED_CARDS_ROLE`: `withdrawToken` (any token, no cap). DAO: `GovToken.forceTokenTransfer`, `FinPro.transferNFT` | see 7.1 |
| Emergency levers | — | Revoke `SIGNER_ROLE` (its admin is `SECURED_ROLE`) to stop all signed diamond actions while verification is on; pause FinLedger and raffles; close DA switches and loans; disable NFT levels; ban accounts; cut the diamond or upgrade a proxy | — |


## 8. Known limitations and intended behavior

1. **DA cap.** Minting stops at `LibDaStorage.MAX_MINTED` (21 million DA over all time).
   - A slot purchase that would pass the cap reverts `NotEnoughSupply` inside `LibDaSubscription._process`. That slot then stops processing until an upgrade of the pool implementation raises the cap.
   - A direct purchase (`TokenReserveV2._buyNow`) reverts the same way.
   - Code: `contracts/tokenreserve/LibDaSubscription.sol`, `contracts/TokenReserveV2.sol`.
2. **Expired freezes stay releasable.** A sponsor share over the sponsor's limit (on a first purchase or an AutoBuy) is frozen for `FREEZE_TIME` (72 hours). `LibMarketingLogic._unfreeze` pays freezes in order without checking their `deadline`, and every purchase of the frozen user (AutoBuy included) and `tryUnfreeze` call it. An expired freeze is therefore still released to the user until `ServiceFacet.claimFreezes` (`SERVICE_ROLE`) claims it for the sponsor chain and the Token Reserve balance.
3. **Unbounded tree compression.** `LibMarketingLogic._distributeTree` pays levels 1-22, and it does not spend a level on an upline that is banned, has no limit or has an expired NFT (unless an AutoBuy renews it). It keeps loading 22 more uplines (`getUpperUsers`) until level 22 is passed or it reaches the root. The gas used therefore grows with the number of skipped uplines and has no bound. Renewals and upgrades extend terms, and a long chain expiring at the same time is not expected. `test/PurchaseGas.ts` measures the worst case of the 22 nearest uplines with AutoBuy against the BSC transaction gas cap: about 8.6 million gas, and 9.2 million when the buyer is a DA subscriber whose upgrade also catches up a slot 10 days behind, runs a due auto-sale stage and buys day 0 of the new limit.
   - **Registration walks to the root.** Placing a new user in the tree (`LibTreeLogic._incrementUp`) adds 1 to `subTreeUserAmount` of every ancestor, about 7.5 thousand gas per level of depth. It runs inside the user's first purchase. Measured first purchases with the registration (`npx hardhat run scripts/sim/treeDepthGas.ts`): 2.35 million gas at depth 100, 5.36 million at 500, 9.11 million at 1,000. With AutoBuys of all 22 nearest uplines on top, the BSC transaction cap is reached at a depth of about 1,100. Nobody can deepen another user's branch; the depth grows only with real registrations.
4. **DA loans ignore the income limit.** `TokenReserveV2.loan` needs an active NFT, open loans and free DA in the batch. It does not read the diamond income limit, and `depositToUser` credits the loan to the balance whatever the limit.
5. **Ban does not reach FinPro.** `FinProFacet.consumeLimitForFinPro`, `FinLedger` and `FinClaim` do not check `isBanned` (only `depositToFinPro` has `notBanned`). The backend filters banned users out of batches and signatures.
6. **Matching Bonus on Gift NFTs.** `LibMarketingLogic._matchingDistribute` checks `earnedByRef` against the threshold and `nftLevel < 4` on the upline's main NFT, but not its type. A Gift NFT of level 4 or above therefore qualifies.
7. **FinPro refund amount is fixed at signing.** The `FinLedger.requestRefund` signature covers `(sender, productId, positionId, amount, deadline)` and carries no expected position body. Bodies are kept off chain. If a compound into the position (`compoundMarketing`, `recordPassiveCompound`, `reinvest`) lands between signing and execution, the body has changed, but the refund still pays the signed `amount` and marks the position `REFUNDED`.
8. **Tree root as a buyer.** The root is registered with sponsor 0. Its purchases go through `upgradeRegular`, `reBuy` or AutoBuy (`exists` is true), and `distributeToUser` pays nothing to id 0.
   - `_sponsorDistribute` returns nothing for sponsor 0: on any purchase of the root (manual, AutoBuy or renewal by term) the sponsor share stays in the remainder and goes to the dev balance as undistributed. Nothing is frozen or reported for id 0.
9. **Test code never reaches mainnet.**
   - `TestingFacet` is not part of the mainnet facet set, and the upgrade cut removes every selector outside that set. Every writing function of it also reverts `MainnetForbidden` on chain id 56.
   - The repository source holds the mainnet constants.
   - On chain id 56 the code itself accepts only the mainnet DA timing (`LibDaBatch.checkTiming`) and the mainnet NFT terms (`LibMembershipLogic.init`).

## 9. Build and test

Requirements:

- **Node.js 18.18 or later.** Hardhat 2.24.1 is locked in `package-lock.json`.
- **No `.env`.** The configuration defines only the local Hardhat network.
- **On Windows**, run from a path whose drive letter is upper case (`F:\...`, not `f:\...`). A lower-case drive letter loads two copies of chai and the suite fails.

```
npm ci
npx hardhat compile                     # solc 0.8.28, viaIR, optimizer runs 10, storageLayout output
npx hardhat test                        # whole suite (tests deploy contracts directly, no deploy scripts)
npx hardhat test test/<File>.ts         # one file
npx hardhat coverage                    # .solcover.js skips interfaces, utility, USDT, storage, LibErrors/Events/Types/Constants
npx hardhat run scripts/upgrades/checkStorageLayout.ts
```

Notes on the commands:

- **Compiler settings.** `hardhat.config.ts` holds the settings the contracts are deployed with: solc 0.8.28, viaIR, optimizer with 10 runs, literal sources in the metadata.
- **Contract size check.** `hardhat-contract-sizer` runs on every compile with `strict: true`, so a contract over the EIP-170 limit fails the build. The only exception is `contracts/test/TokenReserveV2Harness.sol`, which is why the Hardhat network sets `allowUnlimitedContractSize`.
- **Fixture.** `test/utils/deployFixture.ts` builds the whole system with the mainnet DA timing and NFT terms.
- **Random runs.** `DAV2_SEEDS` sets the run count in `DAv2Prototype.ts` and `DAv2TokenReserve.ts`. `DAV2_BREAKER_SEEDS` sets it in `DAv2Breaker.ts`, and `DAV2_FINDINGS=1` runs that file's skipped prototype cases.

| Test file | Covers |
|---|---|
| `test/Admin.ts` | Gift NFT changes, NFT ranges and upper bounds, the diamond ignoring the sanctions list, holder change event, `reduceLimit`, `claimInactive`, default admin transfer |
| `test/AmlChecks.ts` | `buyChecks`: signature binding, price to the CheckerAML recipient, one payment per purchase id, no fee or marketing |
| `test/AuditFixes.ts` | Regression tests of pre-audit fixes: ban rules, wallet change and business sale without an NFT, FinLedger passive with user id, `setClaim` once, pool claim and `availableOf`, no diamond allowance to the pool, the parameter sum with the matching rounded up, the root's sponsor share, the pool and node checks of `UpgradeInit_DAv2`, the NFT metadata URL of `UpgradeInit_NftBaseUrl`, no accumulative transfer to oneself |
| `test/CardsPaymasterRWA.ts` | Deposits, signed claims, withdrawal caps and windows, emergency withdrawal |
| `test/DAO.ts` | Proposals and execution by `SERVICE_ROLE`, voting rules, DAO calls on the diamond |
| `test/DAv2Breaker.ts` | Adversarial comparison of `SubscriptionSim` with the TypeScript reference model |
| `test/DAv2DemoTiming.ts` | TokenReserveV2 with a short timing profile on the real diamond |
| `test/DAv2Diamond.ts` | DA parameters and DAO ranges in the diamond, rebuy threshold, DA NFT price, income limit charge on a sale |
| `test/DAv2Model.ts` | The TypeScript reference model: specification examples and random runs |
| `test/DAv2Node.ts` | DepositTRv2: counted deposits per source, pours (percent, interval, 20% cap), admin settings, holder pours, upgrade |
| `test/DAv2Prototype.ts` | Random reference-model runs replayed on `SubscriptionSim` |
| `test/DAv2Reader.ts` | TokenReserveV2Reader: views only, no shared selector, fallback behavior |
| `test/DAv2RequestPayment.ts` | `payRequest`: signature binding, one payment per request, money to the node |
| `test/DAv2Sizes.ts` | EIP-170 size of TokenReserveV2, its libraries, reader and node |
| `test/DAv2TokenReserve.ts` | Random reference-model runs replayed on TokenReserveV2 through `TokenReserveV2Harness` |
| `test/DAv2TokenReserveDiamond.ts` | TokenReserveV2 with the real diamond: balances, slots and auto sale by role, sale through the income limit and node, the sale minimum, loans, promo, switches, diamond callbacks, no pour while only the predeposit DA exist, the ban, the autobuy after an NFT level drop |
| `test/EarnLevels.ts` | Personal tree depth set by the DAO, kept by user id |
| `test/FinCoreInvest.ts` | Claim-spot joins into FinTree by `FINCORE_SIGNER_ROLE` signatures, writer handover |
| `test/FinPro.ts` | FinPro.sol and FinProNFT: positions, requests and claims, auto-reinvest, refunds, admin and DAO functions, soulbound NFT |
| `test/FinProMvp.ts` | FinProFacet (consent, limit spend, deposit from balance), FinParams, FinCoreInvestV2, FinLedger (batches, user operations, positions, passive), FinClaim, implementation validity |
| `test/FinTree.ts` | FinTree initialization, placement identical to the diamond tree, writers, AdminContract resolution |
| `test/GiftBatch.ts` | `sendGiftBatch` |
| `test/GiftRaffle.ts` | Raffles end to end with `VRFWrapperMock` and a fixed vector (`test/fixtures/giftRaffleVector.json`), a VRF answer without a number, the gas of a raffle of 100 new vouchers |
| `test/Marketing.ts` | Sponsor bonus and freezes, tree levels, matching, fees, accumulative share, AutoBuy, unfreeze and freeze claims |
| `test/Membership.ts` | NFT term, legacy dates, expired NFTs in marketing, purchases after expiry, renewal by term |
| `test/ParametersStore.ts` | Parameter key store, ranges, update path, getters, migration from the old struct |
| `test/Payments.ts` | Deposit and withdrawal, `transferAccumulative`, `reduceLimit` |
| `test/PurchaseGas.ts` | Worst-case NFT purchase gas against the BSC transaction gas cap of 16,777,216, also for a DA subscriber's upgrade |
| `test/Roles.ts` | `utils/roles.ts` against the role getters of the contracts |
| `test/Signatures.ts` | Signed voucher and gift transfers, business sale; deadline as a one-time nonce |
| `test/UserIds.ts` | `UserCreated` events and `emitUserIds` |
| `test/Vouchers.ts` | Voucher purchase (single and batches), partial and full use, burn after expiry |
