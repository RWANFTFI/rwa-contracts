import { ethers, network } from "hardhat";
import { Fragment, FunctionFragment, HDNodeWallet, Interface, Mnemonic, Signer } from 'ethers';
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { setBalance } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { PaymentFacet, TokenReserve, USDT } from "../../typechain-types";

export async function getWallets(amount: number) {
  const mnemonic = Mnemonic.fromPhrase(
    "test test test test test test test test test test test junk"
  );
  const wallets = [];
  for (let i = 3; i < amount + 3; i++) {
    const w = HDNodeWallet.fromMnemonic(
      mnemonic,
      `m/44'/60'/0'/0/${i}`
    ).connect(ethers.provider);
    await setBalance(w.address, ethers.parseEther("1"))
    wallets.push(w);
  }
  return wallets
}

export function getSelectors(contractInterface: Interface): string[] {
  return (contractInterface.fragments as Fragment[])
    .filter((f): f is FunctionFragment => f.type === "function")
    .map(f => contractInterface.getFunction(f.name)!.selector);
}

/// deadline of a diamond backend signature the way the backend sets it: a few minutes from now. "Now" is the next
/// block: after loadFixture restores a snapshot the next block follows the wall clock, not the restored latest block
export async function signatureDeadline() {
  const pending = await network.provider.send("eth_getBlockByNumber", ["pending", false])
  return BigInt(pending.timestamp) + 600n
}

export async function signWD(verifyingContract: string, signer: SignerWithAddress, sender: string, amount: bigint, deadline: bigint) {
  const domain = {
    name: 'Marketing',
    version: '1',
    chainId: network.config.chainId,
    verifyingContract
  };
  const types = {
    Withdraw: [
      { name: 'sender', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const signature = await signer.signTypedData(domain, types, { sender, amount, deadline });
  return signature
}

export async function signDP(verifyingContract: string, signer: SignerWithAddress, sender: string, amount: bigint, deadline: bigint) {
  const domain = {
    name: 'Marketing',
    version: '1',
    chainId: network.config.chainId,
    verifyingContract
  };
  const types = {
    Deposit: [
      { name: 'sender', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const signature = await signer.signTypedData(domain, types, { sender, amount, deadline });
  return signature
}

export async function depositSigned(payment: PaymentFacet, signer: SignerWithAddress, user: Signer, amount: bigint, txFee: bigint) {
  const deadline = await signatureDeadline()
  const signature = await signDP(await payment.getAddress(), signer, await user.getAddress(), amount, deadline)
  return payment.connect(user).deposit(amount, deadline, signature, { value: txFee })
}

/// TokenReserve.deposit is open to SERVICE_ROLE only: the deployer funds the service account
export async function depositReserve(usdt: USDT, tokenReserve: TokenReserve, service: Signer, amount: bigint) {
  await usdt.transfer(service, amount)
  await usdt.connect(service).approve(tokenReserve, amount)
  return tokenReserve.connect(service).deposit(amount)
}

export async function signGift(verifyingContract: string, signer: SignerWithAddress, sender: string, to: string, tokenId: bigint, deadline: bigint) {
  const domain = {
    name: 'Marketing',
    version: '1',
    chainId: network.config.chainId,
    verifyingContract
  };
  const types = {
    GiftNFT: [
      { name: 'sender', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const signature = await signer.signTypedData(domain, types, { sender, to, tokenId, deadline });
  return signature
}

export async function signVoucher(verifyingContract: string, signer: SignerWithAddress, sender: string, to: string, tokenId: bigint, deadline: bigint) {
  const domain = {
    name: 'Marketing',
    version: '1',
    chainId: network.config.chainId,
    verifyingContract
  };
  const types = {
    TransferVoucher: [
      { name: 'sender', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const signature = await signer.signTypedData(domain, types, { sender, to, tokenId, deadline });
  return signature
}

export async function signSell(verifyingContract: string, signer: SignerWithAddress, sender: string, newOwner: string, deadline: bigint) {
  const domain = {
    name: 'Marketing',
    version: '1',
    chainId: network.config.chainId,
    verifyingContract
  };
  const types = {
    SellBusiness: [
      { name: 'sender', type: 'address' },
      { name: 'newOwner', type: 'address' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const signature = await signer.signTypedData(domain, types, { sender, newOwner, deadline });
  return signature
}

const finProDomain = (verifyingContract: string) => ({
  name: 'FinPro',
  version: '1',
  chainId: network.config.chainId,
  verifyingContract
});

export async function signCreateNFT(verifyingContract: string, signer: SignerWithAddress, sender: string, amount: bigint, autoReinvest: boolean, lockDuration: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    CreateNFT: [
      { name: 'sender', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'autoReinvest', type: 'bool' },
      { name: 'lockDuration', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, amount, autoReinvest, lockDuration, deadline, nonce });
}

export async function signAddFunds(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenId: bigint, amount: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    AddFunds: [
      { name: 'sender', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenId, amount, deadline, nonce });
}

export async function signRequest(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenId: bigint, reinvestAmount: bigint, claimAmount: bigint, nextRequestDeadline: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    Request: [
      { name: 'sender', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'reinvestAmount', type: 'uint256' },
      { name: 'claimAmount', type: 'uint256' },
      { name: 'nextRequestDeadline', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenId, reinvestAmount, claimAmount, nextRequestDeadline, deadline, nonce });
}

export async function signBatchRequest(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenIds: bigint[], claimAmounts: bigint[], nextRequestDeadline: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    BatchRequest: [
      { name: 'sender', type: 'address' },
      { name: 'tokenIds', type: 'uint256[]' },
      { name: 'claimAmounts', type: 'uint256[]' },
      { name: 'nextRequestDeadline', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenIds, claimAmounts, nextRequestDeadline, deadline, nonce });
}

export async function signClaim(verifyingContract: string, signer: SignerWithAddress, sender: string, requestIds: bigint[], deadline: bigint, nonce: bigint) {
  const types = {
    Claim: [
      { name: 'sender', type: 'address' },
      { name: 'requestIds', type: 'uint256[]' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, requestIds, deadline, nonce });
}

export async function signEnableAutoReinvest(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenId: bigint, lockDuration: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    EnableAutoReinvest: [
      { name: 'sender', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'lockDuration', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenId, lockDuration, deadline, nonce });
}

export async function signDisableAutoReinvest(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenId: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    DisableAutoReinvest: [
      { name: 'sender', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenId, deadline, nonce });
}

export async function signRequestRefund(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenId: bigint, amount: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    RequestRefund: [
      { name: 'sender', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenId, amount, deadline, nonce });
}

export async function signRefund(verifyingContract: string, signer: SignerWithAddress, sender: string, tokenId: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    Refund: [
      { name: 'sender', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finProDomain(verifyingContract), types, { sender, tokenId, deadline, nonce });
}

export async function signAccumulative(verifyingContract: string, signer: SignerWithAddress, sender: string, to: string, amount: bigint, deadline: bigint) {
  const domain = {
    name: 'Marketing',
    version: '1',
    chainId: network.config.chainId,
    verifyingContract
  };
  const types = {
    TransferAccumulative: [
      { name: 'sender', type: 'address' },
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  const signature = await signer.signTypedData(domain, types, { sender, to, amount, deadline });
  return signature
}

const cardsPaymasterDomain = (verifyingContract: string) => ({
  name: 'CardsPaymasterRWA',
  version: '1',
  chainId: network.config.chainId,
  verifyingContract
});

export async function signCardsClaim(verifyingContract: string, signer: SignerWithAddress, sender: string, amount: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    Claim: [
      { name: 'sender', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(cardsPaymasterDomain(verifyingContract), types, { sender, amount, deadline, nonce });
}
const finCoreInvestDomain = (verifyingContract: string) => ({
  name: 'FinCoreInvest',
  version: '1',
  chainId: network.config.chainId,
  verifyingContract
});

export async function signFinCoreJoin(verifyingContract: string, signer: SignerWithAddress, sender: string, sponsor: string, deadline: bigint) {
  const types = {
    Join: [
      { name: 'sender', type: 'address' },
      { name: 'sponsor', type: 'address' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finCoreInvestDomain(verifyingContract), types, { sender, sponsor, deadline });
}

export async function signProductClaim(verifyingContract: string, signer: SignerWithAddress, sender: string, amount: bigint, deadline: bigint, nonce: bigint) {
  const types = {
    Claim: [
      { name: 'sender', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finCoreInvestDomain(verifyingContract), types, { sender, amount, deadline, nonce });
}

const finCoreInvestV2Domain = (verifyingContract: string) => ({
  name: 'FinCoreInvest',
  version: '2',
  chainId: network.config.chainId,
  verifyingContract
});

export async function signFinCoreJoinV2(verifyingContract: string, signer: SignerWithAddress, sender: string, sponsor: string, deadline: bigint) {
  const types = {
    Join: [
      { name: 'sender', type: 'address' },
      { name: 'sponsor', type: 'address' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finCoreInvestV2Domain(verifyingContract), types, { sender, sponsor, deadline });
}

export async function signFinCoreDeposit(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  positionId: bigint,
  amount: bigint,
  sponsor: string,
  deadline: bigint
) {
  const types = {
    Deposit: [
      { name: 'sender', type: 'address' },
      { name: 'positionId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'sponsor', type: 'address' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finCoreInvestV2Domain(verifyingContract), types, {
    sender,
    positionId,
    amount,
    sponsor,
    deadline
  });
}

const finLedgerDomain = (verifyingContract: string) => ({
  name: 'FinLedger',
  version: '1',
  chainId: network.config.chainId,
  verifyingContract
});

export async function signFinLedgerReinvest(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  productId: number,
  positionId: bigint,
  amount: bigint,
  deadline: bigint
) {
  const types = {
    Reinvest: [
      { name: 'sender', type: 'address' },
      { name: 'productId', type: 'uint32' },
      { name: 'positionId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, { sender, productId, positionId, amount, deadline });
}

export async function signFinLedgerAutoCompound(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  productId: number,
  enabled: boolean,
  deadline: bigint
) {
  const types = {
    SetAutoCompound: [
      { name: 'sender', type: 'address' },
      { name: 'productId', type: 'uint32' },
      { name: 'enabled', type: 'bool' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, { sender, productId, enabled, deadline });
}

export async function signFinLedgerWithdraw(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  productId: number,
  amount: bigint,
  deadline: bigint
) {
  const types = {
    RequestWithdraw: [
      { name: 'sender', type: 'address' },
      { name: 'productId', type: 'uint32' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, { sender, productId, amount, deadline });
}

export async function signFinLedgerPassiveWithdraw(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  userId: bigint,
  productId: number,
  amount: bigint,
  expectedUsed: bigint,
  deadline: bigint
) {
  const types = {
    RequestPassiveWithdraw: [
      { name: 'sender', type: 'address' },
      { name: 'userId', type: 'uint64' },
      { name: 'productId', type: 'uint32' },
      { name: 'amount', type: 'uint256' },
      { name: 'expectedUsed', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, { sender, userId, productId, amount, expectedUsed, deadline });
}

export async function signFinLedgerPassiveReinvest(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  userId: bigint,
  productId: number,
  positionId: bigint,
  amount: bigint,
  expectedUsed: bigint,
  deadline: bigint
) {
  const types = {
    ReinvestPassive: [
      { name: 'sender', type: 'address' },
      { name: 'userId', type: 'uint64' },
      { name: 'productId', type: 'uint32' },
      { name: 'positionId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'expectedUsed', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, {
    sender,
    userId,
    productId,
    positionId,
    amount,
    expectedUsed,
    deadline
  });
}

export async function signFinLedgerPassiveCompound(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  productId: number,
  percent: number,
  deadline: bigint
) {
  const types = {
    SetPassiveCompound: [
      { name: 'sender', type: 'address' },
      { name: 'productId', type: 'uint32' },
      { name: 'percent', type: 'uint16' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, { sender, productId, percent, deadline });
}

export async function signFinLedgerRefund(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  productId: number,
  positionId: bigint,
  amount: bigint,
  deadline: bigint
) {
  const types = {
    RequestRefund: [
      { name: 'sender', type: 'address' },
      { name: 'productId', type: 'uint32' },
      { name: 'positionId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(finLedgerDomain(verifyingContract), types, { sender, productId, positionId, amount, deadline });
}

export async function signFinClaim(
  verifyingContract: string,
  signer: SignerWithAddress,
  sender: string,
  requestIds: bigint[],
  deadline: bigint
) {
  const domain = { name: 'FinClaim', version: '1', chainId: network.config.chainId, verifyingContract };
  const types = {
    Claim: [
      { name: 'sender', type: 'address' },
      { name: 'requestIds', type: 'uint256[]' },
      { name: 'deadline', type: 'uint256' }
    ]
  };
  return signer.signTypedData(domain, types, { sender, requestIds, deadline });
}

/// points the diamond at a fresh AdminContract through diamondCut, the way a future upgrade would;
/// the caller must own the diamond and becomes DEFAULT_ADMIN_ROLE of the new AdminContract
export async function switchAdminContract(diamond: string) {
  const next = await ethers.deployContract("AdminContract");
  const init = await ethers.deployContract("AdminContractSwitch");
  const cut = await ethers.getContractAt("IDiamondCut", diamond);
  await cut.diamondCut([], init.target, init.interface.encodeFunctionData("switchAdminContract", [next.target]));
  return next;
}
