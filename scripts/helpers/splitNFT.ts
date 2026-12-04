// @ts-ignore
import { NFTStruct, GiftNFTStruct, RangesGiftStruct } from '../../typechain-types/contracts/diamond/facets/ParametersFacet';
// @ts-ignore
import { RangesNFTStruct } from '../../typechain-types/contracts/diamond/libraries/LibEvents';
import { parseEther } from 'ethers';

export function splitNFT(raw: any): { nft: NFTStruct; rangesNFT: RangesNFTStruct } {
  const {
    price, limit, supply, giftDistribution, unlocksAfter,
    autoBuys, earnLevels, farmingTime, miningTime, level, isDisabled, periods,
    priceMin, priceMax, limitMin, limitMax,
    autoBuysMin, autoBuysMax,
    farmingTimeMin, farmingTimeMax,
    miningTimeMin, miningTimeMax,
    earnLevelsMin, earnLevelsMax
  } = raw;

  const nft: NFTStruct = {
    ...{
      price: parseEther(price.toString()), limit: parseEther(limit.toString()), 
      supply, unlocksAfter,
      autoBuys, earnLevels, farmingTime, miningTime, level, isDisabled, periods
    }
  };

  const rangesNFT: RangesNFTStruct = {
    ...{
      priceMin: parseEther(priceMin.toString()), priceMax: parseEther(priceMax.toString()), 
      limitMin: parseEther(limitMin.toString()), limitMax: parseEther(limitMax.toString()),
      autoBuysMin, autoBuysMax,
      farmingTimeMin, farmingTimeMax,
      miningTimeMin, miningTimeMax,
      earnLevelsMin, earnLevelsMax
    }
  };

  return { nft, rangesNFT };
}

export function splitGift(raw: any): { nft: GiftNFTStruct; rangesNFT: RangesGiftStruct } {
  const {
    price, priceMin, priceMax, limit, limitMin, limitMax, supply, accumulativePercent, earnLevels, level, allowedUpgradeLevel
  } = raw;

  const nft: NFTStruct = {
    ...{
      price: parseEther(price.toString()), limit: parseEther(limit.toString()), 
      supply, accumulativePercent, earnLevels, level, allowedUpgradeLevel
    }
  };

  const rangesNFT: RangesNFTStruct = {
    ...{
      priceMin: parseEther(priceMin.toString()), priceMax: parseEther(priceMax.toString()), 
      limitMin: parseEther(limitMin.toString()), limitMax: parseEther(limitMax.toString()),
    }
  };

  return { nft, rangesNFT };
}