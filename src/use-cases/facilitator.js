/*
  Facilitator use case for BCH and fungible CashToken payment verification.

  High-level overview:
  - A client submits a signed authorization referencing a prepaid UTXO.
  - The facilitator validates that UTXO on-chain.
  - For BCH, the prepaid balance is the UTXO's satoshi value.
  - For CashTokens, the prepaid balance is the fungible token amount.
  - Each unique payment authorization is debited exactly once.
  - Settlement returns the original funding transaction; the facilitator does
    not send BCH or tokens from its own wallet.

  Wallet-adapter requirement:
  adapters.bchnRpc.validateUtxo({ txid, vout, expectedAddress }) must return an object like:

  {
    isValid: true,
    receiverAddress: 'bitcoincash:...',
    utxoAmountSat: '1000',
    tokenData: {
      category: '<64-character category ID>',
      amount: '500',
      nft: null
    }
  }

  For an ordinary BCH output, tokenData should be null or omitted.
*/

import { createHash } from 'node:crypto'
import parseAsset from './parse-asset.js'

// BCH mainnet CAIP-2 identifier.
const BCH_MAINNET_CAIP2 = 'bip122:000000000000000000651ef99cb9fcbe'

/**
 * Normalizes BCH network identifiers to support both v1 ('bch') and
 * v2 (CAIP-2) formats.
 *
 * @param {string} network Network identifier.
 * @returns {string} Normalized network identifier.
 */
function normalizeNetwork (network) {
  if (!network) return BCH_MAINNET_CAIP2
  if (network === 'bch') return BCH_MAINNET_CAIP2
  if (network === BCH_MAINNET_CAIP2) return BCH_MAINNET_CAIP2

  // Preserve other bip122 networks rather than treating them as BCH mainnet.
  if (network.startsWith('bip122:')) return network

  return network
}

/**
 * Checks whether two identifiers both refer to BCH mainnet.
 *
 * @param {string} network1 First identifier.
 * @param {string} network2 Second identifier.
 * @returns {boolean} True when both are BCH mainnet.
 */
function networksMatch (network1, network2) {
  const normalized1 = normalizeNetwork(network1)
  const normalized2 = normalizeNetwork(network2)

  return (
    normalized1 === BCH_MAINNET_CAIP2 &&
    normalized2 === BCH_MAINNET_CAIP2 &&
    normalized1 === normalized2
  )
}

/**
 * Returns a stable asset identifier for comparisons and database keys.
 *
 * parseAsset() is expected to return an object shaped approximately like:
 *
 * BCH:
 *   { type: 'bch', id: 'BCH', ledgerId: 'bch' }
 *
 * CashToken:
 *   {
 *     type: 'cashToken',
 *     id: '<category>',
 *     category: '<category>',
 *     ledgerId: 'cashtoken:<category>'
 *   }
 *
 * @param {Object} asset Parsed asset.
 * @returns {string} Asset ID.
 */
function getAssetId (asset) {
  if (asset.type === 'bch') return 'BCH'

  return String(asset.id ?? asset.category).toLowerCase()
}

/**
 * Returns the prefix used for asset-aware ledger keys.
 *
 * @param {Object} asset Parsed asset.
 * @returns {string} Ledger prefix.
 */
function getAssetLedgerId (asset) {
  if (asset.ledgerId) return asset.ledgerId
  if (asset.type === 'bch') return 'bch'

  return `cashtoken:${getAssetId(asset)}`
}

/**
 * Creates an asset-aware UTXO ledger key.
 *
 * A CashToken UTXO contains both BCH and token value, so the asset must be
 * part of the key to prevent those balances from being confused.
 *
 * @param {Object} asset Parsed asset.
 * @param {string} txid Transaction ID.
 * @param {number|string} vout Output index.
 * @returns {string} Ledger key.
 */
function createUtxoId (asset, txid, vout) {
  return `${getAssetLedgerId(asset)}:${txid}:${vout}`
}

/**
 * Extracts the payment amount from v1 or v2 payment requirements.
 *
 * @param {Object} paymentRequirements Payment requirements.
 * @returns {bigint} Required atomic amount.
 */
function getRequiredAmount (paymentRequirements) {
  const value =
    paymentRequirements?.amount ??
    paymentRequirements?.minAmountRequired ??
    paymentRequirements?.maxAmountRequired ??
    0

  return BigInt(String(value))
}

/**
 * Extracts the on-chain balance for the requested asset.
 *
 * @param {Object} utxoValidation Wallet-adapter validation result.
 * @param {Object} asset Parsed asset.
 * @returns {bigint} Satoshis for BCH or atomic fungible token units.
 */
function getFundingBalance (utxoValidation, asset) {
  if (asset.type === 'bch') {
    const amount = BigInt(String(utxoValidation.utxoAmountSat ?? 0))

    if (amount <= 0n) {
      throw new Error('invalid_bch_amount')
    }

    return amount
  }

  // Support either name while the wallet adapter is being migrated.
  const token = utxoValidation.tokenData ?? utxoValidation.token ?? null

  if (!token) {
    throw new Error('funding_output_has_no_cashtoken')
  }

  const expectedCategory = getAssetId(asset)
  const actualCategory = String(token.category ?? '').toLowerCase()

  if (!actualCategory || actualCategory !== expectedCategory) {
    throw new Error('token_category_mismatch')
  }

  // First implementation supports fungible-only token outputs.
  if (token.nft) {
    throw new Error('nft_outputs_not_supported')
  }

  const amount = BigInt(String(token.amount ?? 0))

  if (amount <= 0n) {
    throw new Error('invalid_token_amount')
  }

  return amount
}

/**
 * Creates a stable ID for an authorization so retries are not charged twice.
 *
 * @param {Object} paymentPayload Signed payment payload.
 * @param {Object} paymentRequirements Payment requirements.
 * @returns {string} SHA-256 payment ID.
 */
function createPaymentId (paymentPayload, paymentRequirements) {
  const authorization = paymentPayload?.payload?.authorization ?? {}
  const signature = paymentPayload?.payload?.signature ?? ''

  const identity = {
    signature,
    authorization,
    requirements: {
      scheme: paymentRequirements?.scheme ?? '',
      network: normalizeNetwork(paymentRequirements?.network),
      asset: String(paymentRequirements?.asset ?? 'BCH').toLowerCase(),
      amount: String(
        paymentRequirements?.amount ??
        paymentRequirements?.minAmountRequired ??
        paymentRequirements?.maxAmountRequired ??
        0
      ),
      payTo: paymentRequirements?.payTo ?? ''
    }
  }

  return createHash('sha256')
    .update(JSON.stringify(identity))
    .digest('hex')
}

class FacilitatorUseCase {
  constructor (localConfig = {}) {
    this.adapters = localConfig.adapters

    if (!this.adapters) {
      throw new Error(
        'Instance of adapters must be passed in when instantiating Facilitator Use Case.'
      )
    }

    // Per-process locks prevent simultaneous requests from debiting the same
    // prepaid UTXO at the same time.
    this.utxoLocks = new Map()

    this.listSupportedKinds = this.listSupportedKinds.bind(this)
    this.validateUtxo = this.validateUtxo.bind(this)
    this.verifyPayment = this.verifyPayment.bind(this)
    this.settlePayment = this.settlePayment.bind(this)
    this.findUtxoByAddress = this.findUtxoByAddress.bind(this)
    this.addUtxoToAddressDb = this.addUtxoToAddressDb.bind(this)
    this.updateUtxoInAddressDb = this.updateUtxoInAddressDb.bind(this)
    this.removeUtxoFromAddressDb = this.removeUtxoFromAddressDb.bind(this)
  }

  /**
   * Returns supported x402 payment kinds.
   *
   * The `cashtokens` extension means the same UTXO scheme can use a
   * 64-character CashToken category ID in paymentRequirements.asset.
   *
   * @returns {Object} Supported kinds, extensions, and signers.
   */
  listSupportedKinds () {
    return {
      kinds: [
        {
          x402Version: 2,
          scheme: 'utxo',
          network: BCH_MAINNET_CAIP2
        }
      ],
      extensions: ['cashtokens'],
      signers: {
        'bip122:*': []
      }
    }
  }

  /**
   * Runs a callback while holding a per-UTXO in-process lock.
   *
   * This protects a single facilitator process. If multiple facilitator
   * instances share the same database, replace this with a distributed lock or
   * a database transaction that provides compare-and-swap semantics.
   *
   * @param {string} key Lock key.
   * @param {Function} callback Async callback.
   * @returns {Promise<*>} Callback result.
   */
  async withUtxoLock (key, callback) {
    const previous = this.utxoLocks.get(key) ?? Promise.resolve()

    let release
    const gate = new Promise(resolve => {
      release = resolve
    })

    const queueTail = previous.then(() => gate)
    this.utxoLocks.set(key, queueTail)

    await previous

    try {
      return await callback()
    } finally {
      release()

      if (this.utxoLocks.get(key) === queueTail) {
        this.utxoLocks.delete(key)
      }
    }
  }

  /**
   * Reads a previously processed payment from the UTXO database.
   *
   * Payment records are stored in the same LevelDB using a distinct prefix so
   * no additional adapter is required.
   *
   * @param {string} paymentId Payment ID.
   * @returns {Promise<Object|null>} Stored payment record or null.
   */
  async getPaymentRecord (paymentId) {
    const utxoDb = this.adapters?.levelDB?.utxoDb

    if (!utxoDb) {
      throw new Error('UTXO database not initialized')
    }

    try {
      return await utxoDb.get(`payment:${paymentId}`)
    } catch (err) {
      return null
    }
  }

  /**
   * Stores an idempotency record for a processed payment.
   *
   * @param {string} paymentId Payment ID.
   * @param {Object} record Payment record.
   * @returns {Promise<void>}
   */
  async putPaymentRecord (paymentId, record) {
    const utxoDb = this.adapters?.levelDB?.utxoDb

    if (!utxoDb) {
      throw new Error('UTXO database not initialized')
    }

    await utxoDb.put(`payment:${paymentId}`, record)
  }

  /**
   * Finds an existing prepaid UTXO for "check my tab" mode.
   *
   * Selection is FIFO and asset-aware.
   *
   * @param {string} payerAddress Payer BCH address.
   * @param {string} payTo Resource-server address.
   * @param {bigint} requiredValue Required atomic amount.
   * @param {Object} asset Parsed asset.
   * @returns {Promise<Object|null>} Selected UTXO record or null.
   */
  async findUtxoByAddress (payerAddress, payTo, requiredValue, asset) {
    try {
      const addressDb = this.adapters?.levelDB?.addressDb

      if (!addressDb) {
        throw new Error('Address database not initialized')
      }

      let addressUtxos = []

      try {
        addressUtxos = await addressDb.get(payerAddress)

        if (!Array.isArray(addressUtxos)) {
          addressUtxos = []
        }
      } catch (err) {
        return null
      }

      const expectedAsset = getAssetId(asset).toLowerCase()

      const validUtxos = addressUtxos
        .filter(utxo => {
          const receiverMatches = utxo.receiverAddress === payTo
          const recordAsset = String(utxo.asset ?? 'BCH').toLowerCase()
          const assetMatches = recordAsset === expectedAsset
          const remainingBalance = BigInt(
            utxo.remainingBalance ??
            utxo.remainingBalanceSat ??
            '0'
          )
          const hasSufficientBalance = remainingBalance >= requiredValue

          return receiverMatches && assetMatches && hasSufficientBalance
        })
        .sort((a, b) => {
          const timeA = new Date(a.firstSeen || 0).getTime()
          const timeB = new Date(b.firstSeen || 0).getTime()

          return timeA - timeB
        })

      return validUtxos.length > 0 ? validUtxos[0] : null
    } catch (err) {
      console.error('Error in findUtxoByAddress:', err)
      return null
    }
  }

  /**
   * Validates an on-chain funding UTXO and debits the prepaid ledger once.
   *
   * @param {Object} params Validation parameters.
   * @param {Object} params.paymentPayload Signed payment payload.
   * @param {Object} params.paymentRequirements Payment requirements.
   * @param {Object|null} params.selectedUtxo Selected check-my-tab UTXO.
   * @param {string} params.paymentId Idempotency ID.
   * @returns {Promise<Object>} Validation result.
   */
  async validateUtxo ({
    paymentPayload,
    paymentRequirements,
    selectedUtxo = null,
    paymentId
  }) {
    try {
      if (!paymentPayload?.payload?.authorization) {
        return {
          isValid: false,
          invalidReason: 'missing_authorization'
        }
      }

      const asset = parseAsset(paymentRequirements)
      const { authorization } = paymentPayload.payload
      const { txid, vout } = authorization
      const payerAddress = authorization.from

      let actualTxid = txid
      let actualVout = vout

      if (txid === '*') {
        if (!selectedUtxo) {
          return {
            isValid: false,
            invalidReason: 'no_utxo_found_for_address'
          }
        }

        actualTxid = selectedUtxo.txid
        actualVout = selectedUtxo.vout
      }

      if (!actualTxid || actualVout === undefined || actualVout === null) {
        return {
          isValid: false,
          invalidReason: 'invalid_utxo_reference'
        }
      }

      const callCost = getRequiredAmount(paymentRequirements)

      if (callCost <= 0n) {
        return {
          isValid: false,
          invalidReason: 'invalid_required_amount'
        }
      }

      const utxoDb = this.adapters?.levelDB?.utxoDb
      const addressDb = this.adapters?.levelDB?.addressDb

      if (!utxoDb || !addressDb) {
        throw new Error('UTXO or address database not initialized')
      }

      const utxoId = createUtxoId(asset, actualTxid, actualVout)

      return await this.withUtxoLock(utxoId, async () => {
        // A duplicate verify or settle call returns the original result without
        // charging the ledger again.
        const priorPayment = await this.getPaymentRecord(paymentId)

        if (priorPayment?.verification) {
          return priorPayment.verification
        }

        // BCHN is required in production for CashToken-aware UTXO inspection.
        // The legacy wallet fallback keeps existing BCH-only unit tests and
        // deployments working while they migrate their adapter wiring.
        const walletAdapter =
          this.adapters.bchnRpc ?? this.adapters.bchWallet

        if (!walletAdapter?.validateUtxo) {
          throw new Error('UTXO validation adapter not initialized')
        }

        // Always revalidate the output on-chain. This prevents a client from
        // spending the funding UTXO and continuing to use a stale local tab.
        const utxoValidation = await walletAdapter.validateUtxo({
          txid: actualTxid,
          vout: actualVout,
          expectedAddress: paymentRequirements.payTo
        })

        if (!utxoValidation?.isValid) {
          return {
            isValid: false,
            invalidReason:
              utxoValidation?.invalidReason ||
              'utxo_not_found_or_spent'
          }
        }

        const receiverAddress = utxoValidation.receiverAddress
        const expectedReceiver = paymentRequirements.payTo

        if (!receiverAddress || receiverAddress !== expectedReceiver) {
          return {
            isValid: false,
            invalidReason: 'funding_output_recipient_mismatch'
          }
        }

        let fundingBalance

        try {
          fundingBalance = getFundingBalance(utxoValidation, asset)
        } catch (err) {
          return {
            isValid: false,
            invalidReason: err.message
          }
        }

        let utxoInfo = null

        try {
          utxoInfo = await utxoDb.get(utxoId)
        } catch (err) {
          /* UTXO has not been added to the ledger yet. */
        }

        const currentRemaining = utxoInfo
          ? BigInt(
              utxoInfo.remainingBalance ??
              utxoInfo.remainingBalanceSat ??
              '0'
            )
          : fundingBalance

        const totalDebited = utxoInfo
          ? BigInt(
              utxoInfo.totalDebited ??
              utxoInfo.totalDebitedSat ??
              '0'
            )
          : 0n

        // Ensure an old or malformed record cannot be used for another asset.
        if (utxoInfo) {
          const storedAsset = String(utxoInfo.asset ?? 'BCH').toLowerCase()
          const expectedAsset = getAssetId(asset).toLowerCase()

          if (storedAsset !== expectedAsset) {
            return {
              isValid: false,
              invalidReason: 'ledger_asset_mismatch'
            }
          }

          if (utxoInfo.receiverAddress !== expectedReceiver) {
            return {
              isValid: false,
              invalidReason: 'ledger_recipient_mismatch'
            }
          }

          if (BigInt(String(utxoInfo.transactionValue ?? fundingBalance)) !== fundingBalance) {
            return {
              isValid: false,
              invalidReason: 'funding_balance_changed'
            }
          }
        }

        const updatedRemaining = currentRemaining - callCost

        if (updatedRemaining < 0n) {
          return {
            isValid: false,
            invalidReason:
              asset.type === 'cashToken'
                ? 'insufficient_token_balance'
                : 'insufficient_utxo_balance',
            remainingBalance: currentRemaining.toString(),
            ...(asset.type === 'bch'
              ? { remainingBalanceSat: currentRemaining.toString() }
              : { remainingBalanceToken: currentRemaining.toString() })
          }
        }

        const updatedTotalDebited = totalDebited + callCost
        const timestamp = new Date().toISOString()

        const updatedRecord = {
          ...(utxoInfo ?? {}),
          utxoId,
          txid: actualTxid,
          vout: actualVout,
          payerAddress,
          receiverAddress,
          asset: getAssetId(asset),
          assetType: asset.type,
          transactionValue: fundingBalance.toString(),
          remainingBalance: updatedRemaining.toString(),
          totalDebited: updatedTotalDebited.toString(),
          firstSeen: utxoInfo?.firstSeen ?? timestamp,
          lastUpdated: timestamp,
          lastChecked: timestamp
        }

        // Keep the old BCH field names so existing BCH consumers and tests do
        // not break during migration.
        if (asset.type === 'bch') {
          updatedRecord.transactionValueSat = updatedRecord.transactionValue
          updatedRecord.remainingBalanceSat = updatedRecord.remainingBalance
          updatedRecord.totalDebitedSat = updatedRecord.totalDebited
        }

        const verification = {
          isValid: true,
          asset: getAssetId(asset),
          assetType: asset.type,
          remainingBalance: updatedRemaining.toString(),
          utxoInfo: updatedRecord
        }

        if (asset.type === 'bch') {
          verification.remainingBalanceSat = updatedRemaining.toString()
        } else {
          verification.remainingBalanceToken = updatedRemaining.toString()
        }

        const paymentRecord = {
          paymentId,
          status: 'verified',
          payer: payerAddress,
          asset: getAssetId(asset),
          assetType: asset.type,
          txid: actualTxid,
          vout: actualVout,
          utxoId,
          verification,
          createdAt: timestamp,
          updatedAt: timestamp
        }

        // Store the ledger update and idempotency record atomically when the
        // LevelDB wrapper exposes batch().
        if (typeof utxoDb.batch === 'function') {
          const operations = [
            {
              type: 'put',
              key: `payment:${paymentId}`,
              value: paymentRecord
            }
          ]

          // Once a tab is exhausted, keep only the payment record. Otherwise,
          // store the updated UTXO balance.
          if (updatedRemaining === 0n) {
            operations.push({ type: 'del', key: utxoId })
          } else {
            operations.push({
              type: 'put',
              key: utxoId,
              value: updatedRecord
            })
          }

          await utxoDb.batch(operations)
        } else {
          if (updatedRemaining === 0n) {
            try {
              await utxoDb.del(utxoId)
            } catch (err) {
              /* The record may not have existed yet. */
            }
          } else {
            await utxoDb.put(utxoId, updatedRecord)
          }

          await this.putPaymentRecord(paymentId, paymentRecord)
        }

        if (updatedRemaining === 0n) {
          await this.removeUtxoFromAddressDb(
            addressDb,
            payerAddress,
            utxoId
          )
        } else if (utxoInfo) {
          await this.updateUtxoInAddressDb(
            addressDb,
            payerAddress,
            updatedRecord
          )
        } else {
          await this.addUtxoToAddressDb(
            addressDb,
            payerAddress,
            updatedRecord
          )
        }

        return verification
      })
    } catch (err) {
      console.error('Error in validateUtxo:', err)

      return {
        isValid: false,
        invalidReason: 'unexpected_utxo_validation_error',
        errorMessage: err.message
      }
    }
  }

  /**
   * Adds or replaces a UTXO record in the payer-address secondary index.
   *
   * @param {Object} addressDb Address database.
   * @param {string} payerAddress Payer address.
   * @param {Object} utxoRecord UTXO record.
   * @returns {Promise<void>}
   */
  async addUtxoToAddressDb (addressDb, payerAddress, utxoRecord) {
    try {
      let addressUtxos = []

      try {
        addressUtxos = await addressDb.get(payerAddress)

        if (!Array.isArray(addressUtxos)) {
          addressUtxos = []
        }
      } catch (err) {
        addressUtxos = []
      }

      const existingIndex = addressUtxos.findIndex(
        utxo => utxo.utxoId === utxoRecord.utxoId
      )

      if (existingIndex >= 0) {
        addressUtxos[existingIndex] = utxoRecord
      } else {
        addressUtxos.push(utxoRecord)
      }

      await addressDb.put(payerAddress, addressUtxos)
    } catch (err) {
      console.error('Error adding UTXO to addressDb:', err)
    }
  }

  /**
   * Updates a UTXO in the payer-address secondary index.
   *
   * @param {Object} addressDb Address database.
   * @param {string} payerAddress Payer address.
   * @param {Object} utxoRecord UTXO record.
   * @returns {Promise<void>}
   */
  async updateUtxoInAddressDb (addressDb, payerAddress, utxoRecord) {
    try {
      let addressUtxos = []

      try {
        addressUtxos = await addressDb.get(payerAddress)

        if (!Array.isArray(addressUtxos)) return
      } catch (err) {
        return
      }

      const index = addressUtxos.findIndex(
        utxo => utxo.utxoId === utxoRecord.utxoId
      )

      if (index >= 0) {
        addressUtxos[index] = utxoRecord
        await addressDb.put(payerAddress, addressUtxos)
      }
    } catch (err) {
      console.error('Error updating UTXO in addressDb:', err)
    }
  }

  /**
   * Removes a UTXO from the payer-address secondary index.
   *
   * @param {Object} addressDb Address database.
   * @param {string} payerAddress Payer address.
   * @param {string} utxoId Asset-aware UTXO ID.
   * @returns {Promise<void>}
   */
  async removeUtxoFromAddressDb (addressDb, payerAddress, utxoId) {
    try {
      let addressUtxos = []

      try {
        addressUtxos = await addressDb.get(payerAddress)

        if (!Array.isArray(addressUtxos)) return
      } catch (err) {
        return
      }

      const filteredUtxos = addressUtxos.filter(
        utxo => utxo.utxoId !== utxoId
      )

      if (filteredUtxos.length === 0) {
        await addressDb.del(payerAddress)
      } else {
        await addressDb.put(payerAddress, filteredUtxos)
      }
    } catch (err) {
      console.error('Error removing UTXO from addressDb:', err)
    }
  }

  /**
   * Verifies a signed payment authorization and debits its prepaid balance.
   *
   * Repeated calls with the same signed authorization return the previously
   * stored response instead of debiting again.
   *
   * @param {Object} paymentPayload Signed payment authorization.
   * @param {Object} paymentRequirements Expected payment details.
   * @returns {Promise<Object>} Verification response.
   */
  async verifyPayment (paymentPayload, paymentRequirements) {
    console.log(
      'FacilitatorUseCase verifyPayment() paymentPayload:',
      paymentPayload
    )
    console.log(
      'FacilitatorUseCase verifyPayment() paymentRequirements:',
      paymentRequirements
    )

    try {
      const payloadScheme =
        paymentPayload?.accepted?.scheme ?? paymentPayload?.scheme
      const payloadNetwork =
        paymentPayload?.accepted?.network ?? paymentPayload?.network

      if (!networksMatch(paymentRequirements?.network, payloadNetwork)) {
        return {
          isValid: false,
          invalidReason: 'invalid_network',
          payer: ''
        }
      }

      if (
        paymentRequirements?.scheme !== 'utxo' ||
        payloadScheme !== 'utxo'
      ) {
        return {
          isValid: false,
          invalidReason: 'invalid_scheme',
          payer: ''
        }
      }

      const payload = paymentPayload?.payload

      if (!payload?.authorization || !payload?.signature) {
        return {
          isValid: false,
          invalidReason: 'invalid_payload',
          payer: ''
        }
      }

      const { authorization, signature } = payload
      const payerAddress = authorization.from ?? ''

      if (!payerAddress) {
        return {
          isValid: false,
          invalidReason: 'missing_payer',
          payer: ''
        }
      }

      let asset

      try {
        asset = parseAsset(paymentRequirements)
      } catch (err) {
        return {
          isValid: false,
          invalidReason: err.message || 'invalid_asset',
          payer: payerAddress
        }
      }

      const requiredAmount = getRequiredAmount(paymentRequirements)

      if (requiredAmount <= 0n) {
        return {
          isValid: false,
          invalidReason: 'invalid_required_amount',
          payer: payerAddress
        }
      }

      const expectedAsset = getAssetId(asset).toLowerCase()

      // Normalize BCH aliases and CashToken category IDs before comparison.
      const assetMatches = rawAsset => {
        try {
          return getAssetId(
            parseAsset({ asset: rawAsset ?? 'BCH' })
          ).toLowerCase() === expectedAsset
        } catch {
          return false
        }
      }

      if (!assetMatches(authorization.asset)) {
        return {
          isValid: false,
          invalidReason: 'asset_mismatch',
          payer: payerAddress
        }
      }

      if (authorization.to !== paymentRequirements.payTo) {
        return {
          isValid: false,
          invalidReason: 'pay_to_mismatch',
          payer: payerAddress
        }
      }

      if (BigInt(String(authorization.value ?? 0)) !== requiredAmount) {
        return {
          isValid: false,
          invalidReason: 'amount_mismatch',
          payer: payerAddress
        }
      }

      // If the v2 accepted object includes payment-critical fields, ensure they
      // also match the resource server's requirements.
      const accepted = paymentPayload.accepted

      if (accepted) {
        if (
          accepted.payTo !== undefined &&
          accepted.payTo !== paymentRequirements.payTo
        ) {
          return {
            isValid: false,
            invalidReason: 'accepted_pay_to_mismatch',
            payer: payerAddress
          }
        }

        if (
          accepted.amount !== undefined &&
          BigInt(String(accepted.amount)) !== requiredAmount
        ) {
          return {
            isValid: false,
            invalidReason: 'accepted_amount_mismatch',
            payer: payerAddress
          }
        }

        if (
          accepted.asset !== undefined &&
          !assetMatches(accepted.asset)
        ) {
          return {
            isValid: false,
            invalidReason: 'accepted_asset_mismatch',
            payer: payerAddress
          }
        }
      }

      if (
        authorization.expiresAt !== undefined &&
        Date.now() > Number(authorization.expiresAt)
      ) {
        return {
          isValid: false,
          invalidReason: 'authorization_expired',
          payer: payerAddress
        }
      }

      const messageToVerify = JSON.stringify(authorization)
      const bchnRpc = this.adapters.bchnRpc
      const legacyVerifyMessage =
        this.adapters?.bchWallet?.bchjs?.BitcoinCash?.verifyMessage

      let isValidSignature = false

      try {
        if (typeof bchnRpc?.verifyMessage === 'function') {
          isValidSignature = await bchnRpc.verifyMessage(
            payerAddress,
            signature,
            messageToVerify
          )
        } else if (typeof legacyVerifyMessage === 'function') {
          // BCHN is preferred. This fallback preserves legacy BCH-only tests
          // and does not perform CashToken UTXO validation.
          isValidSignature = legacyVerifyMessage(
            payerAddress,
            signature,
            messageToVerify
          )
        } else {
          throw new Error('Message verification adapter not initialized')
        }
      } catch (error) {
        this.adapters.logger.error(
          'Error verifying signature:',
          error
        )

        return {
          isValid: false,
          invalidReason: 'invalid_exact_bch_payload_signature',
          payer: payerAddress
        }
      }

      if (!isValidSignature) {
        return {
          isValid: false,
          invalidReason: 'invalid_exact_bch_payload_signature',
          payer: payerAddress
        }
      }

      const paymentId = createPaymentId(
        paymentPayload,
        paymentRequirements
      )

      const priorPayment = await this.getPaymentRecord(paymentId)

      if (priorPayment?.response) {
        return priorPayment.response
      }

      if (priorPayment?.verification) {
        return this.buildVerificationResponse(
          payerAddress,
          priorPayment.verification
        )
      }

      const isCheckMyTabMode = authorization.txid === '*'
      let selectedUtxo = null

      if (isCheckMyTabMode) {
        selectedUtxo = await this.findUtxoByAddress(
          payerAddress,
          paymentRequirements.payTo,
          requiredAmount,
          asset
        )

        if (!selectedUtxo) {
          return {
            isValid: false,
            invalidReason: 'no_utxo_found_for_address',
            payer: payerAddress
          }
        }
      }

      const utxoValidation = await this.validateUtxo({
        paymentPayload,
        paymentRequirements,
        selectedUtxo,
        paymentId
      })

      if (!utxoValidation.isValid) {
        return {
          isValid: false,
          invalidReason:
            utxoValidation.invalidReason || 'invalid_utxo',
          payer: payerAddress,
          ...(utxoValidation.remainingBalance !== undefined
            ? { remainingBalance: utxoValidation.remainingBalance }
            : {}),
          ...(utxoValidation.remainingBalanceSat !== undefined
            ? { remainingBalanceSat: utxoValidation.remainingBalanceSat }
            : {}),
          ...(utxoValidation.remainingBalanceToken !== undefined
            ? {
                remainingBalanceToken:
                  utxoValidation.remainingBalanceToken
              }
            : {})
        }
      }

      const response = this.buildVerificationResponse(
        payerAddress,
        utxoValidation
      )

      // validateUtxo() stores the payment record before returning. Add the
      // final public response so future retries can return it directly.
      const storedPayment = await this.getPaymentRecord(paymentId)

      if (storedPayment) {
        storedPayment.response = response
        storedPayment.updatedAt = new Date().toISOString()
        await this.putPaymentRecord(paymentId, storedPayment)
      }

      return response
    } catch (error) {
      this.adapters.logger.error('Error in verifyPayment:', error)

      return {
        isValid: false,
        invalidReason: 'unexpected_verify_error',
        payer:
          paymentPayload?.payload?.authorization?.from || ''
      }
    }
  }

  /**
   * Converts the internal UTXO validation result into an x402 verification
   * response.
   *
   * @param {string} payerAddress Payer address.
   * @param {Object} validation Internal validation result.
   * @returns {Object} Public verification response.
   */
  buildVerificationResponse (payerAddress, validation) {
    const response = {
      isValid: true,
      payer: payerAddress,
      asset: validation.asset,
      assetType: validation.assetType,
      remainingBalance: validation.remainingBalance
    }

    if (validation.remainingBalanceSat !== undefined) {
      response.remainingBalanceSat = validation.remainingBalanceSat
    }

    if (validation.remainingBalanceToken !== undefined) {
      response.remainingBalanceToken =
        validation.remainingBalanceToken
    }

    if (validation.utxoInfo) {
      response.ledgerEntry = {
        utxoId: validation.utxoInfo.utxoId,
        txid: validation.utxoInfo.txid,
        vout: validation.utxoInfo.vout,
        asset: validation.utxoInfo.asset,
        assetType: validation.utxoInfo.assetType,
        transactionValue:
          validation.utxoInfo.transactionValue,
        totalDebited: validation.utxoInfo.totalDebited,
        remainingBalance:
          validation.utxoInfo.remainingBalance,
        lastUpdated: validation.utxoInfo.lastUpdated
      }

      if (validation.assetType === 'bch') {
        response.ledgerEntry.transactionValueSat =
          validation.utxoInfo.transactionValueSat
        response.ledgerEntry.totalDebitedSat =
          validation.utxoInfo.totalDebitedSat
        response.ledgerEntry.remainingBalanceSat =
          validation.utxoInfo.remainingBalanceSat
      }
    }

    return response
  }

  /**
   * Settles a verified prepaid-UTXO payment.
   *
   * In this protocol, the referenced UTXO is already the funding transaction.
   * The facilitator therefore does not spend its own wallet. Calling
   * verifyPayment() here is safe because verification is idempotent.
   *
   * @param {Object} paymentPayload Signed payment authorization.
   * @param {Object} paymentRequirements Expected payment details.
   * @returns {Promise<Object>} Settlement result.
   */
  async settlePayment (paymentPayload, paymentRequirements) {
    this.adapters.logger.info(
      'FacilitatorUseCase settlePayment() paymentPayload:',
      paymentPayload
    )
    this.adapters.logger.info(
      'FacilitatorUseCase settlePayment() paymentRequirements:',
      paymentRequirements
    )

    try {
      const verification = await this.verifyPayment(
        paymentPayload,
        paymentRequirements
      )

      if (!verification.isValid) {
        return {
          success: false,
          errorReason:
            verification.invalidReason || 'invalid_payment',
          transaction: '',
          network: BCH_MAINNET_CAIP2,
          payer: verification.payer || ''
        }
      }

      const authorization = paymentPayload.payload.authorization
      const actualTxid =
        verification.ledgerEntry?.txid ?? authorization.txid
      const actualVout =
        verification.ledgerEntry?.vout ?? authorization.vout

      const response = {
        success: true,
        transaction: actualTxid,
        vout: actualVout,
        network: BCH_MAINNET_CAIP2,
        payer: verification.payer,
        asset: verification.asset,
        assetType: verification.assetType,
        remainingBalance: verification.remainingBalance
      }

      if (verification.remainingBalanceSat !== undefined) {
        response.remainingBalanceSat =
          verification.remainingBalanceSat
      }

      if (verification.remainingBalanceToken !== undefined) {
        response.remainingBalanceToken =
          verification.remainingBalanceToken
      }

      return response
    } catch (error) {
      this.adapters.logger.error(
        'Error in settlePayment:',
        error
      )

      return {
        success: false,
        errorReason: 'unexpected_settle_error',
        transaction: '',
        network: BCH_MAINNET_CAIP2,
        payer:
          paymentPayload?.payload?.authorization?.from || ''
      }
    }
  }
}

export {
  BCH_MAINNET_CAIP2,
  createPaymentId,
  createUtxoId,
  getFundingBalance,
  networksMatch,
  normalizeNetwork
}

export default FacilitatorUseCase
