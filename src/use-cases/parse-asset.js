const BCH_ASSET = 'BCH'
const LEGACY_BCH_ASSET =
  '0x0000000000000000000000000000000000000001'
const TOKEN_CATEGORY_PATTERN = /^[0-9a-f]{64}$/i

function parseAsset (paymentRequirements = {}) {
  const rawAsset = String(paymentRequirements.asset ?? BCH_ASSET)

  if (
    rawAsset.toUpperCase() === BCH_ASSET ||
    rawAsset.toLowerCase() === LEGACY_BCH_ASSET
  ) {
    return {
      type: 'bch',
      id: BCH_ASSET,
      ledgerId: 'bch'
    }
  }

  if (!TOKEN_CATEGORY_PATTERN.test(rawAsset)) {
    throw new Error('invalid_asset')
  }

  const category = rawAsset.toLowerCase()

  return {
    type: 'cashToken',
    id: category,
    category,
    ledgerId: `cashtoken:${category}`
  }
}

export {
  BCH_ASSET,
  LEGACY_BCH_ASSET,
  TOKEN_CATEGORY_PATTERN
}
export default parseAsset
