/*
  BCHN JSON-RPC adapter for x402 BCH and fungible CashToken payments.

  Responsibilities:
  - Verify BCH signed messages with `verifymessage`.
  - Inspect live UTXOs with `gettxout`.
  - Return CashToken category, fungible amount, and optional NFT data.
  - Compare locking scripts rather than CashAddress text, so token-aware and
    ordinary encodings of the same destination are treated as equivalent.
*/

class BchnRpcAdapter {
  constructor (config = {}) {
    this.rpcUrl =
      config.rpcUrl ??
      process.env.BCHN_RPC_URL ??
      'http://127.0.0.1:8332'

    this.rpcUser =
      config.rpcUser ??
      process.env.BCHN_RPC_USER

    this.rpcPassword =
      config.rpcPassword ??
      process.env.BCHN_RPC_PASSWORD

    this.timeoutMs = Number(
      config.timeoutMs ??
      process.env.BCHN_RPC_TIMEOUT_MS ??
      15000
    )

    this.fetchImpl = config.fetchImpl ?? globalThis.fetch

    if (typeof this.fetchImpl !== 'function') {
      throw new Error(
        'Global fetch is unavailable. Use Node.js 18+ or pass fetchImpl.'
      )
    }
  }

  async callRpc (method, params = []) {
    if (!this.rpcUser || !this.rpcPassword) {
      throw new Error(
        'BCHN RPC credentials are missing. Set BCHN_RPC_USER and BCHN_RPC_PASSWORD.'
      )
    }

    const credentials = Buffer.from(
      `${this.rpcUser}:${this.rpcPassword}`
    ).toString('base64')

    const controller = new AbortController()
    const timeout = setTimeout(
      () => controller.abort(),
      this.timeoutMs
    )

    try {
      const response = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${credentials}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          jsonrpc: '1.0',
          id: 'x402-bch-cashtokens',
          method,
          params
        }),
        signal: controller.signal
      })

      const text = await response.text()
      let body

      try {
        body = JSON.parse(text)
      } catch (err) {
        throw new Error(
          `BCHN RPC returned non-JSON data (${response.status}): ${text}`
        )
      }

      if (!response.ok) {
        throw new Error(
          `BCHN RPC returned HTTP ${response.status}: ${JSON.stringify(body)}`
        )
      }

      if (body.error) {
        throw new Error(
          body.error.message || JSON.stringify(body.error)
        )
      }

      return body.result
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(
          `BCHN RPC request timed out after ${this.timeoutMs} ms`
        )
      }

      throw err
    } finally {
      clearTimeout(timeout)
    }
  }

  async healthCheck () {
    const info = await this.callRpc('getblockchaininfo')

    return {
      chain: info.chain,
      blocks: info.blocks,
      headers: info.headers,
      verificationProgress: info.verificationprogress
    }
  }

  async verifyMessage (address, signature, message) {
    if (!address || !signature || typeof message !== 'string') {
      return false
    }

    return Boolean(
      await this.callRpc('verifymessage', [
        address,
        signature,
        message
      ])
    )
  }

  async getAddressScript (address) {
    const result = await this.callRpc('validateaddress', [address])

    if (!result?.isvalid || !result.scriptPubKey) {
      throw new Error('invalid_expected_address')
    }

    return {
      address: result.address ?? address,
      scriptPubKey: String(result.scriptPubKey).toLowerCase(),
      isTokenAware: Boolean(result.istokenaware)
    }
  }

  async validateUtxo ({ txid, vout, expectedAddress = null }) {
    if (
      typeof txid !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(txid) ||
      !Number.isInteger(vout) ||
      vout < 0
    ) {
      return {
        isValid: false,
        invalidReason: 'invalid_utxo_reference'
      }
    }

    try {
      // include_mempool=true: an output spent by a mempool transaction is not
      // returned, preventing continued use of a locally cached prepaid tab.
      const output = await this.callRpc('gettxout', [
        txid,
        vout,
        true
      ])

      if (!output) {
        return {
          isValid: false,
          invalidReason: 'utxo_spent_or_missing'
        }
      }

      const outputScript = String(
        output.scriptPubKey?.hex ?? ''
      ).toLowerCase()

      if (!outputScript) {
        return {
          isValid: false,
          invalidReason: 'missing_output_script'
        }
      }

      let receiverAddress =
        output.scriptPubKey?.addresses?.[0] ?? null

      if (expectedAddress) {
        const expected = await this.getAddressScript(expectedAddress)

        if (expected.scriptPubKey !== outputScript) {
          return {
            isValid: false,
            invalidReason: 'funding_output_recipient_mismatch'
          }
        }

        // Return the expected representation after confirming that its locking
        // script matches. This avoids token-aware vs ordinary CashAddr mismatch.
        receiverAddress = expectedAddress
      }

      const valueBch = Number(output.value)

      if (!Number.isFinite(valueBch) || valueBch < 0) {
        return {
          isValid: false,
          invalidReason: 'invalid_bch_value'
        }
      }

      // BCH's maximum supply keeps satoshi values inside Number's safe integer
      // range. Round to avoid binary floating-point residue from JSON parsing.
      const utxoAmountSat = BigInt(
        Math.round(valueBch * 100_000_000)
      )

      const tokenData = output.tokenData
        ? {
            category: String(
              output.tokenData.category ?? ''
            ).toLowerCase(),
            amount: String(
              output.tokenData.amount ?? '0'
            ),
            nft: output.tokenData.nft
              ? {
                  capability:
                    output.tokenData.nft.capability,
                  commitment:
                    output.tokenData.nft.commitment
                }
              : null
          }
        : null

      return {
        isValid: true,
        receiverAddress,
        utxoAmountSat: utxoAmountSat.toString(),
        tokenData,
        confirmations: Number(output.confirmations ?? 0),
        scriptPubKey: outputScript,
        coinbase: Boolean(output.coinbase)
      }
    } catch (err) {
      console.error('BCHN validateUtxo error:', err)

      return {
        isValid: false,
        invalidReason: 'bchn_rpc_error',
        errorMessage: err.message
      }
    }
  }
}

export default BchnRpcAdapter
