import { ethers, upgrades } from 'hardhat';
//@ts-ignore
import { NFTStruct, RangesNFTStruct, GiftNFTStruct, RangesGiftStruct } from '../../typechain-types/contracts/Parameters';
import { getSelectors, getWallets } from './testHelpers';
import { splitGift, splitNFT } from '../../scripts/helpers/splitNFT';
import { NFTs } from '../../utils/regularNFT';
import { Gifts } from '../../utils/giftNFT';
import { MaxUint256, parseEther, parseUnits, ZeroAddress } from 'ethers';
import { setBalance } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { deployPoolProxy } from './daLibraries';
import { MAINNET_TIMING, MAINNET_TERMS, contractTiming, membershipInitArgs } from '../../scripts/helpers/daTiming';


export async function deployFixture() {
    const [deployer, signer, holder, service, admin, secured] = await ethers.getSigners();
    const users = await getWallets(30)
    const regularTypes: NFTStruct[] = []
    const regularRanges: RangesNFTStruct[] = []
    const giftTypes: GiftNFTStruct[] = []
    const giftRanges: RangesGiftStruct[] = []

    NFTs.forEach(elem => {
        const { nft, rangesNFT } = splitNFT(elem)
        regularTypes.push(nft)
        regularRanges.push(rangesNFT)
    })

    Gifts.forEach(elem => {
        const { nft, rangesNFT } = splitGift(elem)
        giftTypes.push(nft)
        giftRanges.push(rangesNFT)
    })

    const adminContract = await ethers.deployContract("AdminContract")

    const usdt = await ethers.deployContract("USDT", [deployer, deployer])

    const DiamondCutFacet = await ethers.getContractFactory("DiamondCutFacet");
    const diamondCutFacet = await DiamondCutFacet.deploy();
    await diamondCutFacet.waitForDeployment();
    
    const Diamond = await ethers.getContractFactory("Diamond");
    const diamond = await Diamond.deploy(deployer.address, await diamondCutFacet.getAddress());
    await diamond.waitForDeployment();
    
    const govToken = await ethers.deployContract("GovToken", ["GovToken", "GTK", ethers.parseUnits("10000000", 6), diamond.target])

    const dao = await ethers.deployContract("DAO", [govToken.target, diamond.target, 5, 60 * 60 * 24, ethers.parseUnits("3000000", 6)])
    
    const DiamondLoupeFacet = await ethers.getContractFactory("DiamondLoupeFacet");
    const diamondLoupeFacet = await DiamondLoupeFacet.deploy();
    await diamondLoupeFacet.waitForDeployment();

    const OwnershipFacet = await ethers.getContractFactory("OwnershipFacet");
    const ownershipFacet = await OwnershipFacet.deploy();
    await ownershipFacet.waitForDeployment();

    const AdminFacetImp = await ethers.getContractFactory("AdminFacet");
    const adminFacetImp = await AdminFacetImp.deploy();
    await adminFacetImp.waitForDeployment();

    const ParamFacet = await ethers.getContractFactory("ParametersFacet");
    const paramFacet = await ParamFacet.deploy();
    await paramFacet.waitForDeployment();

    const MarketingFacet = await ethers.getContractFactory("MarketingFacet")
    const marketingFacet = await MarketingFacet.deploy()
    await marketingFacet.waitForDeployment()

    const PaymentFacet = await ethers.getContractFactory("PaymentFacet")
    const paymentFacet = await PaymentFacet.deploy()
    await paymentFacet.waitForDeployment()

    const ResolverFacet = await ethers.getContractFactory("ResolverFacet")
    const resolverFacet = await ResolverFacet.deploy()
    await resolverFacet.waitForDeployment()

    const TreeFacet = await ethers.getContractFactory("TreeFacet")
    const treeFacet = await TreeFacet.deploy()
    await treeFacet.waitForDeployment()

    // the facets by caller: the user's settings, the backend batches, the DAO calls
    const accountFacet = await ethers.deployContract("AccountFacet")
    await accountFacet.waitForDeployment()
    const serviceFacetImp = await ethers.deployContract("ServiceFacet")
    await serviceFacetImp.waitForDeployment()
    const daoFacetImp = await ethers.deployContract("DaoFacet")
    await daoFacetImp.waitForDeployment()

    const viewFacet = await ethers.deployContract("ViewFacet")
    await viewFacet.waitForDeployment()

    const testingFacet = await ethers.deployContract("TestingFacet")
    await testingFacet.waitForDeployment()

    const DiamondInit = await ethers.deployContract("DiamondInit");
    await DiamondInit.waitForDeployment()

    const sanctions = await ethers.deployContract("SanctionsList", [[]])
    await sanctions.waitForDeployment()

    const amlInit = await ethers.deployContract("UpgradeInit_AddSanctions")
    await amlInit.waitForDeployment()

    const amlInitAddress = amlInit.getAddress()

    const dav2Init = await ethers.deployContract("UpgradeInit_DAv2")
    await dav2Init.waitForDeployment()
    // DA v2 node: 3% once a day at the start
    const daNode = (await upgrades.deployProxy(await ethers.getContractFactory("DepositTRv2"), [diamond.target, usdt.target, 30, 24 * 60 * 60])) as any
    const diamondInitAddress = await DiamondInit.getAddress()

    const cut = [
        {
            facetAddress: await diamondLoupeFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(diamondLoupeFacet.interface),
        },
        {
            facetAddress: await ownershipFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(ownershipFacet.interface),
        },
        {
            facetAddress: await adminFacetImp.getAddress(),
            action: 0,
            functionSelectors: getSelectors(adminFacetImp.interface),
        },
        {
            facetAddress: await paramFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(paramFacet.interface),
        },
        {
            facetAddress: await marketingFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(marketingFacet.interface),
        },
        {
            facetAddress: await paymentFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(paymentFacet.interface),
        },
        {
            facetAddress: await resolverFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(resolverFacet.interface),
        },
        {
            facetAddress: await treeFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(treeFacet.interface),
        },
        {
            facetAddress: await accountFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(accountFacet.interface),
        },
        {
            facetAddress: await serviceFacetImp.getAddress(),
            action: 0,
            functionSelectors: getSelectors(serviceFacetImp.interface),
        },
        {
            facetAddress: await daoFacetImp.getAddress(),
            action: 0,
            functionSelectors: getSelectors(daoFacetImp.interface),
        },
        {
            facetAddress: await viewFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(viewFacet.interface),
        },
        {
            facetAddress: await testingFacet.getAddress(),
            action: 0,
            functionSelectors: getSelectors(testingFacet.interface),
        },
    ].filter(f => f.functionSelectors.length > 0);


    const RegularNFT = await ethers.getContractFactory("RegularNFT")
    const AmbNFT = await ethers.getContractFactory("AmbNFT")
    const GiftNFT = await ethers.getContractFactory("GiftNFT")

    const regular = await RegularNFT.deploy(diamond, "Regular NFT", "RNFT", "https://api.rwanftfi.com/v1/nft/info-blockchain/Base")
    await regular.waitForDeployment()

    const gift = await GiftNFT.deploy(diamond, "Gift NFT", "GNFT", "https://api.rwanftfi.com/v1/nft/info-blockchain/Gift")
    await gift.waitForDeployment()

    const ambassador = await AmbNFT.deploy(diamond, "AMBASSADOR NFT", "ANFT", "https://api.rwanftfi.com/v1/nft/info-blockchain/Ambassador")
    await ambassador.waitForDeployment()

    const Voucher = await ethers.getContractFactory("Voucher")
    const voucher = await Voucher.deploy(diamond, "Voucher", "VCHR", "https://api.rwanftfi.com/v1/nft/info-blockchain/Voucher")
    await voucher.waitForDeployment()

    for await (const user of [deployer, signer, ...users]) {
        await setBalance(user.address, ethers.parseEther("10"))
        await usdt.mint(user, ethers.parseEther("1000000"))
        await usdt.connect(user).approve(diamond, ethers.MaxUint256)
    }

    // DA v2: the new TokenReserve on its libraries, the limit multiplier 300%, the
    // catch-up of 10 busy days, 1 USDT behind the first DA; the switches stay closed until the DA admin opens them
    const tokenReserve = await deployPoolProxy()
    await tokenReserve.waitForDeployment()
    await usdt.approve(tokenReserve.target, parseEther("1"))
    await tokenReserve.initialize(usdt.target, diamond.target, daNode.target, 300, 10, parseEther("1"), contractTiming(MAINNET_TIMING))

    const dArgs = {
        paymentToken: usdt.target,
        adminContract: adminContract.target,
        regularContract: regular.target,
        ambContract: ambassador.target,
        giftContract: gift.target,
        voucherContract: voucher.target,
        farmingContract: ZeroAddress,
        tokenReserve: tokenReserve.target,
        dao: dao.target,
        version: "1"
    };

    const mArgs = {
        txFee: parseEther("0.01"),
        treeRoot: deployer.address,
        holder: holder.address
    };

    const pArgs = {
        nfts: regularTypes,
        nftRanges: regularRanges,
        gifts: giftTypes,
        giftRanges
    }

    const initCalldata = DiamondInit.interface.encodeFunctionData("init", [
        dArgs,
        mArgs,
        pArgs
    ]);

    const diamondCut = await ethers.getContractAt("IDiamondCut", await diamond.getAddress());
    const tx = await diamondCut.diamondCut(cut, diamondInitAddress, initCalldata);
    await diamondCut.diamondCut([], amlInitAddress, amlInit.interface.encodeFunctionData("init", [sanctions.target, deployer.address, dao.target]))
    // DA v2 upgrade with the mainnet bounds: price x3 of the upper bound, income limit x10 of the limit
    const dav2Bounds = [
        regularRanges.map((r) => BigInt(r.priceMax.toString()) * 3n),
        regularTypes.map((t) => BigInt(t.limit.toString()) * 10n),
    ]
    await diamondCut.diamondCut([], dav2Init, dav2Init.interface.encodeFunctionData("init", [deployer.address, dao.target, ...dav2Bounds, daNode.target, tokenReserve.target]))
    // NFT term: the mainnet terms and ranges, the legacy dates from now
    const membershipInit = await ethers.deployContract("UpgradeInit_Membership")
    await membershipInit.waitForDeployment()
    await diamondCut.diamondCut([], membershipInit, membershipInit.interface.encodeFunctionData("init", membershipInitArgs(MAINNET_TERMS)))

    const parameters = await ethers.getContractAt("ParametersFacet", diamond)
    const marketing = await ethers.getContractAt("MarketingFacet", diamond)
    const resolver = await ethers.getContractAt("ResolverFacet", diamond)
    const payment = await ethers.getContractAt("PaymentFacet", diamond)
    const adminFacet = await ethers.getContractAt("AdminFacet", diamond)
    const account = await ethers.getContractAt("AccountFacet", diamond)
    const serviceFacet = await ethers.getContractAt("ServiceFacet", diamond)
    const daoFacet = await ethers.getContractAt("DaoFacet", diamond)
    const tree = await ethers.getContractAt("TreeFacet", diamond)
    const view = await ethers.getContractAt("ViewFacet", diamond)
    const testing = await ethers.getContractAt("TestingFacet", diamond)

    await adminContract.grantRole(await adminContract.SECURED_ROLE(), deployer)
    await adminContract.grantRole(await adminContract.ADMIN_ROLE(), admin)
    await adminContract.grantRole(await adminContract.MINTER_ROLE(), admin)
    await adminContract.grantRole(await adminContract.SERVICE_ROLE(), service)
    await adminContract.grantRole(await adminContract.ADMIN_ROLE(), tokenReserve)
    await adminContract.grantRole(await adminContract.SIGNER_ROLE(), signer)
    await adminContract.grantRole(await adminContract.SERVICE_ROLE(), diamond)
    await adminContract.grantRole(await adminContract.SERVICE_ROLE(), tokenReserve)
    await adminContract.grantRole(await tokenReserve.DA_SERVICE_ROLE(), service)
    await adminContract.grantRole(await tokenReserve.DA_ADMIN_ROLE(), admin)

    await govToken.connect(admin).setAllowedSender(deployer, true)
    await govToken.transfer(users[0], ethers.parseUnits("1000000", 6))
    await govToken.transfer(users[1], ethers.parseUnits("1000000", 6))
    await govToken.transfer(users[2], ethers.parseUnits("1000000", 6))
    await govToken.transfer(users[3], ethers.parseUnits("1000000", 6))
    await govToken.transfer(users[4], ethers.parseUnits("1000000", 6))
    await govToken.transfer(users[5], ethers.parseUnits("1000000", 6))
    // await govToken.transfer(users[6], ethers.parseUnits("1000000", 6))
    await govToken.transfer(users[6], ethers.parseUnits("999999", 6))

    const txFee = await view.getTxFee()

    console.log(await view.getAdditionalContract("SANCTIONS_CONTRACT"))

    return {
        deployer,
        signer,
        holder, 
        service, 
        admin, 
        secured,
        users,
        adminContract,
        usdt,
        dao,
        parameters,
        marketing,
        resolver,
        payment,
        adminFacet,
        account,
        serviceFacet,
        daoFacet,
        tree,
        gift,
        regular,
        view,
        tokenReserve,
        voucher,
        testing,
        txFee,
        govToken,
        dav2Init,
        dav2Bounds,
        membershipInit,
        daNode
    }
}