import { ZeroHash, id } from "ethers";

/// Roles of AdminContract. Every contract of the project checks roles in one AdminContract, directly or through the
/// diamond; only the USDT mock and Staking have their own AccessControl. test/Roles.ts checks this list against the
/// contracts: a role that a contract has but this list lacks (or the other way round) fails the test.
///
/// Kinds:
///   root    — grants and revokes roles; no function checks it
///   admin   — admin and safe functions
///   service — backend executors; the DA pool also has ADMIN_ROLE and SERVICE_ROLE (depositToUser, chargeSaleLimit)
///   signer  — backend signature: this role can sign user actions in place of the backend
///
/// Role admin (getRoleAdmin): SECURED_ROLE for ADMIN, SERVICE, SIGNER and MINTER, DEFAULT_ADMIN_ROLE for the rest.
export type RoleKind = "root" | "admin" | "service" | "signer";

export const ROLES = {
  DEFAULT_ADMIN_ROLE: { kind: "root", note: "admin of SECURED and of all product roles" },

  SECURED_ROLE: { kind: "admin", note: "safe: admin of ADMIN/SERVICE/SIGNER/MINTER; FinTree writers, FinLedger in the diamond, raffle settings, DAO.claimInactive, FinFlow (owner, claim reserve)" },
  ADMIN_ROLE: { kind: "admin", note: "diamond admin (txFee, Gift NFT, Ambassador, limits), FinTree.setActive, GovToken" },
  MINTER_ROLE: { kind: "admin", note: "minting of Gift and Ambassador NFTs in the diamond" },
  SERVICE_ROLE: { kind: "service", note: "backend in the diamond (ServiceFacet), DAO.execute, TokenReserve and DepositTR of the first version" },
  SIGNER_ROLE: { kind: "signer", note: "backend signature: diamond, FinFlow, cards" },

  FINPRO_ADMIN_ROLE: { kind: "admin", note: "FinParams, FinLedger (pause, daily limits), FinClaim (reserve)" },
  FINPRO_RELAYER_ROLE: { kind: "service", note: "backend: FinLedger records, FinClaim top-ups" },
  FINPRO_SIGNER_ROLE: { kind: "signer", note: "backend signature: FinLedger, FinClaim" },
  FINCORE_ADMIN_ROLE: { kind: "admin", note: "FinCoreInvestV2.withdrawFunds" },
  FINCORE_SIGNER_ROLE: { kind: "signer", note: "backend signature: FinCoreInvest" },

  DA_ADMIN_ROLE: { kind: "admin", note: "DA v2: pool switches, node percent and interval" },
  DA_SERVICE_ROLE: { kind: "service", note: "DA v2 backend: tick, autosell, pour" },

  RAFFLE_ADMIN_ROLE: { kind: "admin", note: "raffle pause" },
  RAFFLE_SERVICE_ROLE: { kind: "service", note: "raffle backend: draw, replacements" },

  FINFLOW_MAIN_ADMIN_ROLE: { kind: "admin", note: "FinFlow: baseURL, expired claims" },
  FINFLOW_ADMIN_ROLE: { kind: "admin", note: "FinFlow: claim reserve top-ups" },
  FINFLOW_CLAIMER_ROLE: { kind: "admin", note: "FinFlow: withdrawal of company funds to any address" },

  CARDS_ADMIN_ROLE: { kind: "admin", note: "cards: top-ups and withdrawals within the limits" },
  SECURED_CARDS_ROLE: { kind: "admin", note: "cards (safe): limits, emergency withdrawal of any token" },
} as const satisfies Record<string, { kind: RoleKind; note: string }>;

export type RoleName = keyof typeof ROLES;

export const ROLE_NAMES = Object.keys(ROLES) as RoleName[];
export const ROLE_KINDS: RoleKind[] = ["root", "admin", "service", "signer"];

/// bytes32 of a role: keccak256 of the name, zero for DEFAULT_ADMIN_ROLE
export function roleId(name: RoleName): string {
  return name === "DEFAULT_ADMIN_ROLE" ? ZeroHash : id(name);
}

export function rolesOfKind(...kinds: RoleKind[]): RoleName[] {
  return ROLE_NAMES.filter((n) => kinds.includes(ROLES[n].kind));
}

export function isRoleName(name: string): name is RoleName {
  return Object.prototype.hasOwnProperty.call(ROLES, name);
}

/// Role name by bytes32, undefined for a role not in the list
export function roleNameById(roleIdHex: string): RoleName | undefined {
  return ROLE_NAMES.find((n) => roleId(n) === roleIdHex.toLowerCase());
}
