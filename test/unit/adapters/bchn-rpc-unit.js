import { strict as assert } from 'node:assert'
import sinon from 'sinon'

import BchnRpcAdapter from '../../../src/adapters/bchn-rpc.js'

describe('#adapters/bchn-rpc.js', () => {
  let sandbox
  let uut

  const txid = 'a'.repeat(64)
  const tokenCategory = 'b'.repeat(64)
  const expectedAddress = 'bitcoincash:zqexample'
  const scriptPubKey = '76a91400112233445566778899aabbccddeeff0011223388ac'

  beforeEach(() => {
    sandbox = sinon.createSandbox()

    uut = new BchnRpcAdapter({
      rpcUser: 'test-user',
      rpcPassword: 'test-password',
      fetchImpl: sandbox.stub()
    })
  })

  afterEach(() => sandbox.restore())

  describe('#constructor', () => {
    it('should create a BCHN RPC adapter', () => {
      assert.equal(uut.rpcUser, 'test-user')
      assert.equal(uut.rpcPassword, 'test-password')
    })
  })

  describe('#verifyMessage', () => {
    it('should verify a signed message through BCHN', async () => {
      sandbox.stub(uut, 'callRpc').resolves(true)

      const result = await uut.verifyMessage(
        'bitcoincash:qptest',
        'signature',
        '{"test":true}'
      )

      assert.equal(result, true)
      assert.deepEqual(uut.callRpc.firstCall.args, [
        'verifymessage',
        ['bitcoincash:qptest', 'signature', '{"test":true}']
      ])
    })
  })

  describe('#validateUtxo', () => {
    it('should return fungible CashToken data', async () => {
      sandbox.stub(uut, 'callRpc').callsFake(async method => {
        if (method === 'gettxout') {
          return {
            value: 0.00001,
            confirmations: 2,
            coinbase: false,
            scriptPubKey: {
              hex: scriptPubKey,
              addresses: [expectedAddress]
            },
            tokenData: {
              category: tokenCategory.toUpperCase(),
              amount: '500',
              nft: null
            }
          }
        }

        if (method === 'validateaddress') {
          return {
            isvalid: true,
            address: expectedAddress,
            scriptPubKey,
            istokenaware: true
          }
        }

        throw new Error(`Unexpected RPC method: ${method}`)
      })

      const result = await uut.validateUtxo({
        txid,
        vout: 0,
        expectedAddress
      })

      assert.equal(result.isValid, true)
      assert.equal(result.receiverAddress, expectedAddress)
      assert.equal(result.utxoAmountSat, '1000')
      assert.deepEqual(result.tokenData, {
        category: tokenCategory,
        amount: '500',
        nft: null
      })
    })

    it('should reject a spent or missing UTXO', async () => {
      sandbox.stub(uut, 'callRpc').resolves(null)

      const result = await uut.validateUtxo({ txid, vout: 0 })

      assert.equal(result.isValid, false)
      assert.equal(result.invalidReason, 'utxo_spent_or_missing')
    })

    it('should reject a locking-script mismatch', async () => {
      sandbox.stub(uut, 'callRpc').callsFake(async method => {
        if (method === 'gettxout') {
          return {
            value: 0.00001,
            scriptPubKey: {
              hex: scriptPubKey,
              addresses: ['bitcoincash:zqwrong']
            }
          }
        }

        if (method === 'validateaddress') {
          return {
            isvalid: true,
            scriptPubKey: '00'
          }
        }
      })

      const result = await uut.validateUtxo({
        txid,
        vout: 0,
        expectedAddress
      })

      assert.equal(result.isValid, false)
      assert.equal(
        result.invalidReason,
        'funding_output_recipient_mismatch'
      )
    })

    it('should reject malformed UTXO references', async () => {
      const result = await uut.validateUtxo({
        txid: 'not-a-txid',
        vout: -1
      })

      assert.equal(result.isValid, false)
      assert.equal(result.invalidReason, 'invalid_utxo_reference')
    })
  })
})
