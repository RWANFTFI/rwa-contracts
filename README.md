# RWA contracts

Smart contracts of the RWA platform on BNB Smart Chain: an EIP-2535 diamond with accounts, membership NFTs, the
marketing engine and balances in USDT; the DA v2 token pool and its node; the FinPro investment products; the DAO
and its vote token.

**Start with [docs/Audit-Guide.md](docs/Audit-Guide.md).** It explains how the system works, lists every contract
with its role and status against the version live on mainnet, the roles and trust model, upgradeability, known
limitations, and what each test covers.

## Layout

| Path | Content |
|---|---|
| `contracts/` | Contracts (`contracts/test/` and `contracts/sim/` are test-only) |
| `test/` | Hardhat tests |
| `scripts/` | Reference models and helpers used by the tests, the storage layout guard |
| `storage-layout/` | Storage layout baselines |
| `docs/` | The audit guide |

## Build and test

Node.js 18.18 or later. No `.env` is needed.

```
npm ci
npx hardhat compile
npx hardhat test
npx hardhat coverage
npx hardhat run scripts/upgrades/checkStorageLayout.ts
```

On Windows, run from a path whose drive letter is upper case (`F:\...`, not `f:\...`): a lower-case drive letter
loads two copies of chai and the test suite fails.

## License

MIT, see [LICENSE](LICENSE).
