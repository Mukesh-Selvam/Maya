import { useCallback, useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  GatewayDashboard,
  GatewayKey,
  OpenAICompatibleEndpointView,
  GatewayProviderConsentStatus
} from '../../../shared/gateway'

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'An unexpected error occurred.'
  return safeProviderText(message, 256)
}

function safeProviderText(value: string, maximum: number): string {
  const normalized = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(character)
    ) {
      return `\\u${codePoint.toString(16).padStart(4, '0')}`
    }
    return character
  }).join('')
  const prefix = normalized.slice(0, maximum)
  return /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix
}

function endpointDetails(value: string): { origin: string; host: string } | null {
  try {
    const url = new URL(value)
    return { origin: url.origin, host: url.hostname }
  } catch {
    return null
  }
}

function formatDollars(nanoUsd: number, precision = 2): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: precision,
    maximumFractionDigits: precision
  }).format(nanoUsd / 1_000_000_000)
}

function formatStatus(value: string): string {
  return value.replaceAll('_', ' ')
}

function Gateway(): React.JSX.Element {
  const [dashboard, setDashboard] = useState<GatewayDashboard | null>(null)
  const [keyError, setKeyError] = useState('')
  const [geminiKeyLabel, setGeminiKeyLabel] = useState('')
  const [geminiSecret, setGeminiSecret] = useState('')
  const [error, setError] = useState('')
  const [busyAction, setBusyAction] = useState('')
  const [budgetInputs, setBudgetInputs] = useState<Record<string, string>>({})
  const [rotationKeyId, setRotationKeyId] = useState<string | null>(null)
  const [rotationSecret, setRotationSecret] = useState('')
  const [compatibleEndpoint, setCompatibleEndpoint] = useState<OpenAICompatibleEndpointView | null>(
    null
  )
  const [compatibleEndpointUrl, setCompatibleEndpointUrl] = useState('')
  const [compatibleModelId, setCompatibleModelId] = useState('')
  const [compatibleFreeNotBilled, setCompatibleFreeNotBilled] = useState(false)
  const [compatibleInputPrice, setCompatibleInputPrice] = useState('')
  const [compatibleOutputPrice, setCompatibleOutputPrice] = useState('')
  const [originChangeConfirmed, setOriginChangeConfirmed] = useState(false)
  const [compatibleError, setCompatibleError] = useState('')
  const [compatibleNotice, setCompatibleNotice] = useState('')
  const [compatibleKeyLabel, setCompatibleKeyLabel] = useState('')
  const [compatibleSecret, setCompatibleSecret] = useState('')
  const [compatibleKeyError, setCompatibleKeyError] = useState('')
  const [compatibleTestKeyId, setCompatibleTestKeyId] = useState('')
  const [compatibleModelChoices, setCompatibleModelChoices] = useState<string[]>([])
  const [compatibleTestResult, setCompatibleTestResult] = useState('')
  const [providerConsents, setProviderConsents] = useState<GatewayProviderConsentStatus[]>([])

  const applyDashboard = useCallback((data: GatewayDashboard): void => {
    setDashboard(data)
    setBudgetInputs((current) => {
      const next = { ...current }
      for (const key of data.keys) {
        if (next[key.id] === undefined) {
          next[key.id] = (key.monthlyBudgetNanoUsd / 1_000_000_000).toFixed(2)
        }
      }
      return next
    })
  }, [])

  const refreshDashboard = useCallback(async (): Promise<void> => {
    try {
      applyDashboard(await window.orbit.gateway.getDashboard())
    } catch (loadError: unknown) {
      setError(errorMessage(loadError))
    }
  }, [applyDashboard])

  const refreshProviderConsents = useCallback(async (): Promise<void> => {
    try {
      setProviderConsents(await window.orbit.gateway.getProviderConsents())
    } catch (loadError: unknown) {
      setError(errorMessage(loadError))
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    window.orbit.gateway
      .getDashboard()
      .then((data) => {
        if (isMounted) applyDashboard(data)
      })
      .catch((loadError: unknown) => {
        if (isMounted) setError(errorMessage(loadError))
      })
    window.orbit.gateway
      .getCompatibleEndpoint()
      .then((endpoint) => {
        if (!isMounted) return
        setCompatibleEndpoint(endpoint)
        if (!endpoint) return
        setCompatibleEndpointUrl(endpoint.endpointUrl)
        setCompatibleModelId(endpoint.modelId)
        setCompatibleFreeNotBilled(endpoint.freeNotBilled)
        setCompatibleInputPrice(
          endpoint.inputPriceNanoUsdPerMillion === null
            ? ''
            : (endpoint.inputPriceNanoUsdPerMillion / 1_000_000_000).toString()
        )
        setCompatibleOutputPrice(
          endpoint.outputPriceNanoUsdPerMillion === null
            ? ''
            : (endpoint.outputPriceNanoUsdPerMillion / 1_000_000_000).toString()
        )
      })
      .catch((loadError: unknown) => {
        if (isMounted) setCompatibleError(errorMessage(loadError))
      })
    window.orbit.gateway
      .getProviderConsents()
      .then((consents) => {
        if (isMounted) setProviderConsents(consents)
      })
      .catch((loadError: unknown) => {
        if (isMounted) setError(errorMessage(loadError))
      })
    const unsubscribe = window.orbit.gateway.onRequestLogged(() => {
      void refreshDashboard()
    })
    return () => {
      isMounted = false
      unsubscribe()
    }
  }, [applyDashboard, refreshDashboard, refreshProviderConsents])

  const updateKey = async (
    id: string,
    operation: () => Promise<GatewayKey>,
    provider: GatewayKey['provider'] = 'gemini'
  ): Promise<void> => {
    setBusyAction(id)
    if (provider === 'gemini') setKeyError('')
    else setCompatibleKeyError('')
    setError('')
    try {
      await operation()
      await refreshDashboard()
    } catch (operationError: unknown) {
      if (provider === 'gemini') setKeyError(errorMessage(operationError))
      else setCompatibleKeyError(errorMessage(operationError))
      await refreshDashboard()
    } finally {
      setBusyAction('')
    }
  }

  const saveBudget = async (key: GatewayKey): Promise<void> => {
    const dollars = Number(budgetInputs[key.id])
    if (!Number.isFinite(dollars) || dollars < 0 || dollars > 10_000) {
      if (key.provider === 'gemini') setKeyError('Enter a monthly budget from $0 to $10,000.')
      else setCompatibleKeyError('Enter a monthly budget from $0 to $10,000.')
      return
    }
    await updateKey(
      key.id,
      () => window.orbit.gateway.setMonthlyBudget(key.id, Math.round(dollars * 1_000_000_000)),
      key.provider
    )
  }

  const rotateKey = async (
    keyId: string,
    provider: GatewayKey['provider'] = 'gemini'
  ): Promise<void> => {
    await updateKey(keyId, () => window.orbit.gateway.rotateKey(keyId, rotationSecret), provider)
    setRotationSecret('')
    setRotationKeyId(null)
  }

  const revokeKey = async (key: GatewayKey): Promise<void> => {
    const providerName = key.provider === 'gemini' ? 'Gemini' : 'compatible-provider'
    if (!window.confirm(`Remove the local ${providerName} key "${key.label}"?`)) return
    setBusyAction(key.id)
    if (key.provider === 'gemini') setKeyError('')
    else setCompatibleKeyError('')
    try {
      await window.orbit.gateway.revokeKey(key.id)
      await refreshDashboard()
    } catch (revokeError: unknown) {
      if (key.provider === 'gemini') setKeyError(errorMessage(revokeError))
      else setCompatibleKeyError(errorMessage(revokeError))
    } finally {
      setBusyAction('')
    }
  }

  const compatibleKeys = dashboard?.keys.filter((key) => key.provider === 'openai-compatible') ?? []
  const currentOriginKeys = compatibleKeys.filter(
    (key) => key.origin === compatibleEndpoint?.origin && key.status !== 'revoked'
  )
  const endpointDraft = endpointDetails(compatibleEndpointUrl)
  const originChanged =
    compatibleEndpoint !== null &&
    endpointDraft !== null &&
    endpointDraft.origin !== compatibleEndpoint.origin

  const saveCompatibleEndpoint = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setCompatibleError('')
    setCompatibleNotice('')
    setCompatibleTestResult('')
    if (originChanged && !originChangeConfirmed) {
      setCompatibleError(
        'Confirm the origin change before saving. The stored key will be deleted and must be re-entered.'
      )
      return
    }

    const inputPrice = Number(compatibleInputPrice)
    const outputPrice = Number(compatibleOutputPrice)
    if (
      !compatibleFreeNotBilled &&
      (!Number.isFinite(inputPrice) ||
        !Number.isFinite(outputPrice) ||
        inputPrice <= 0 ||
        outputPrice <= 0 ||
        inputPrice > 1000 ||
        outputPrice > 1000)
    ) {
      setCompatibleError(
        'Enter positive input and output prices up to $1,000 per million tokens, or select free / not billed.'
      )
      return
    }

    setBusyAction('compatible-endpoint')
    try {
      const saved = await window.orbit.gateway.configureCompatibleEndpoint({
        endpointUrl: compatibleEndpointUrl,
        modelId: compatibleModelId,
        privateAddressConfirmation: null,
        freeNotBilled: compatibleFreeNotBilled,
        inputPriceNanoUsdPerMillion: compatibleFreeNotBilled
          ? null
          : Math.round(inputPrice * 1_000_000_000),
        outputPriceNanoUsdPerMillion: compatibleFreeNotBilled
          ? null
          : Math.round(outputPrice * 1_000_000_000)
      })
      setCompatibleEndpoint(saved)
      setCompatibleEndpointUrl(saved.endpointUrl)
      setCompatibleModelId(saved.modelId)
      setOriginChangeConfirmed(false)
      setCompatibleModelChoices([])
      setCompatibleTestKeyId('')
      await refreshProviderConsents()
      setCompatibleNotice(
        originChanged
          ? 'Endpoint saved. The previous origin key was deleted and must be entered again.'
          : 'Compatible provider endpoint saved.'
      )
      await refreshDashboard()
    } catch (saveError: unknown) {
      setCompatibleError(errorMessage(saveError))
    } finally {
      setBusyAction('')
    }
  }

  const updateProviderConsent = async (
    consent: GatewayProviderConsentStatus,
    grant: boolean
  ): Promise<void> => {
    const operation = grant
      ? window.orbit.gateway.grantProviderConsent
      : window.orbit.gateway.revokeProviderConsent
    setBusyAction(`consent-${consent.provider}`)
    setError('')
    try {
      const updated = await operation({
        provider: consent.provider,
        modelId: consent.modelId
      })
      setProviderConsents((current) =>
        current.map((item) =>
          item.provider === updated.provider && item.origin === updated.origin ? updated : item
        )
      )
    } catch (consentError: unknown) {
      setError(errorMessage(consentError))
    } finally {
      setBusyAction('')
    }
  }

  const addCompatibleKey = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setBusyAction('add-compatible-key')
    setCompatibleKeyError('')
    setCompatibleNotice('')
    try {
      const key = await window.orbit.gateway.addCompatibleKey({
        label: compatibleKeyLabel,
        secret: compatibleSecret
      })
      setCompatibleKeyLabel('')
      setCompatibleSecret('')
      setCompatibleTestKeyId(key.id)
      setCompatibleNotice('Key stored in Windows safeStorage. It is not shown again.')
      await refreshDashboard()
    } catch (addError: unknown) {
      setCompatibleKeyError(errorMessage(addError))
    } finally {
      setBusyAction('')
    }
  }

  const addGeminiKey = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setBusyAction('add-gemini-key')
    setKeyError('')
    try {
      await window.orbit.gateway.addKey({ label: geminiKeyLabel, secret: geminiSecret })
      setGeminiKeyLabel('')
      setGeminiSecret('')
      await refreshDashboard()
    } catch (addError: unknown) {
      setKeyError(errorMessage(addError))
    } finally {
      setBusyAction('')
    }
  }

  const listCompatibleModels = async (): Promise<void> => {
    if (!compatibleTestKeyId) return
    setBusyAction('compatible-models')
    setCompatibleError('')
    setCompatibleModelChoices([])
    try {
      const result = await window.orbit.gateway.listCompatibleModels(compatibleTestKeyId)
      setCompatibleModelChoices(
        [...new Set(result.models.map((model) => safeProviderText(model, 128)))].slice(0, 256)
      )
    } catch (listError: unknown) {
      setCompatibleError(errorMessage(listError))
    } finally {
      setBusyAction('')
    }
  }

  const testCompatibleConnection = async (): Promise<void> => {
    if (!compatibleTestKeyId) return
    setBusyAction('compatible-test')
    setCompatibleError('')
    setCompatibleTestResult('')
    try {
      const result = await window.orbit.gateway.testCompatibleConnection(compatibleTestKeyId)
      setCompatibleTestResult(
        `Connected to ${safeProviderText(result.host, 255)} with model ${safeProviderText(result.modelId, 128)}.`
      )
    } catch (testError: unknown) {
      setCompatibleError(errorMessage(testError))
    } finally {
      setBusyAction('')
    }
  }

  return (
    <main className="settings-page gateway-page">
      <header className="page-header">
        <p className="eyebrow">ORBIT DESKTOP / PROVIDERS</p>
        <h1>Gateway</h1>
        <p className="page-description">
          Configure online providers, control per-provider consent, and inspect request history.
          Prompts sent to a provider may be logged or used to improve its services.
        </p>
      </header>
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      <section className="settings-section" aria-labelledby="provider-consent-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">DATA SHARING</p>
            <h2 id="provider-consent-heading">Provider consent</h2>
          </div>
          <span className="setting-description">Revocable, expires after 30 days</span>
        </div>
        <p className="compatible-terms-note">
          A consent applies only to the provider, origin and model shown. Each request still
          requires a Send action. Provider terms may allow prompts to be logged or used for
          training; do not send private content unless you accept those terms.
        </p>
        <div className="key-list">
          {providerConsents.map((consent) => {
            const providerName =
              consent.provider === 'gemini' ? 'Google Gemini' : 'OpenAI-compatible provider'
            const host = endpointDetails(consent.origin)?.host ?? consent.origin
            return (
              <article
                className="key-card"
                key={`${consent.provider}:${consent.origin}:${consent.modelId}`}
              >
                <div className="key-card-heading">
                  <div>
                    <h3>{providerName}</h3>
                    <p className="setting-description">
                      Host: {safeProviderText(host, 255)} · Model:{' '}
                      {safeProviderText(consent.modelId, 128)}
                    </p>
                    <p className="setting-description">
                      Origin: {safeProviderText(consent.origin, 512)}
                    </p>
                  </div>
                  <span className={`health-pill ${consent.consented ? 'healthy' : 'unknown'}`}>
                    {consent.consented ? 'consented' : 'consent required'}
                  </span>
                </div>
                <div className="key-actions">
                  {consent.consented ? (
                    <>
                      <span className="setting-description">
                        Expires{' '}
                        {consent.expiresAt ? new Date(consent.expiresAt).toLocaleString() : ''}
                      </span>
                      <button
                        className="danger-button"
                        type="button"
                        disabled={busyAction === `consent-${consent.provider}`}
                        onClick={() => void updateProviderConsent(consent, false)}
                      >
                        Revoke consent
                      </button>
                    </>
                  ) : (
                    <button
                      className="primary-button"
                      type="button"
                      disabled={busyAction === `consent-${consent.provider}`}
                      onClick={() => void updateProviderConsent(consent, true)}
                    >
                      Allow for 30 days
                    </button>
                  )}
                </div>
              </article>
            )
          })}
          {providerConsents.length === 0 && (
            <p className="setting-description">
              Configure a provider to review its host and model consent scope.
            </p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="keys-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">CREDENTIALS</p>
            <h2 id="keys-heading">Gemini keys</h2>
          </div>
          <span className="setting-description">Encrypted by Windows safeStorage</span>
        </div>
        <p className="setting-description key-hint">
          Prompts and conversation history are sent to the selected provider. Free tiers may log or
          use prompts; review provider terms before sending private content.
        </p>
        <form className="key-entry-form" onSubmit={(event) => void addGeminiKey(event)}>
          <label>
            Label
            <input
              value={geminiKeyLabel}
              onChange={(event) => setGeminiKeyLabel(event.currentTarget.value)}
              maxLength={64}
              required
            />
          </label>
          <label>
            API key (write-only)
            <input
              type="password"
              autoComplete="new-password"
              value={geminiSecret}
              onChange={(event) => setGeminiSecret(event.currentTarget.value)}
              minLength={10}
              maxLength={2048}
              required
            />
          </label>
          <button
            className="primary-button"
            type="submit"
            disabled={busyAction === 'add-gemini-key'}
          >
            {busyAction === 'add-gemini-key' ? 'Saving…' : 'Add Gemini key'}
          </button>
        </form>
        <p className="error-message" role="alert">
          {keyError}
        </p>
        <div className="key-list">
          {dashboard?.keys
            .filter((key) => key.provider === 'gemini')
            .map((key) => (
              <article className="key-card" key={key.id}>
                <div className="key-card-heading">
                  <div>
                    <h3>{key.label}</h3>
                    <p className="setting-description">
                      {key.maskedKey} · Added {new Date(key.createdAt).toLocaleDateString()}
                    </p>
                  </div>
                  <span className={`health-pill ${key.health}`}>{key.health}</span>
                </div>
                <div className="key-metadata">
                  <span>
                    Status <strong>{key.status}</strong>
                  </span>
                  <span>
                    This month <strong>{formatDollars(key.monthSpendNanoUsd)}</strong>
                  </span>
                </div>
                <div className="key-actions">
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={busyAction === key.id || key.status === 'revoked'}
                    onClick={() =>
                      void updateKey(
                        key.id,
                        () => window.orbit.gateway.validateKey(key.id),
                        key.provider
                      )
                    }
                  >
                    Validate
                  </button>
                  <label className="budget-input">
                    Monthly limit (USD)
                    <input
                      type="number"
                      min="0"
                      max="10000"
                      step="0.01"
                      value={budgetInputs[key.id] ?? '0.00'}
                      disabled={key.status === 'revoked'}
                      onChange={(event) =>
                        setBudgetInputs((current) => ({
                          ...current,
                          [key.id]: event.currentTarget.value
                        }))
                      }
                    />
                  </label>
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={busyAction === key.id || key.status === 'revoked'}
                    onClick={() => void saveBudget(key)}
                  >
                    Save limit
                  </button>
                  <button
                    className={key.status === 'enabled' ? 'secondary-button' : 'primary-button'}
                    type="button"
                    disabled={busyAction === key.id || key.status === 'revoked'}
                    onClick={() =>
                      void updateKey(
                        key.id,
                        () => window.orbit.gateway.setKeyEnabled(key.id, key.status !== 'enabled'),
                        key.provider
                      )
                    }
                  >
                    {key.status === 'enabled' ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    className="danger-button"
                    type="button"
                    disabled={busyAction === key.id || key.status === 'revoked'}
                    onClick={() => void revokeKey(key)}
                  >
                    Revoke
                  </button>
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={busyAction === key.id || key.status === 'revoked'}
                    onClick={() => {
                      setRotationKeyId(rotationKeyId === key.id ? null : key.id)
                      setRotationSecret('')
                    }}
                  >
                    Rotate
                  </button>
                </div>
                {rotationKeyId === key.id && (
                  <form
                    className="rotation-form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void rotateKey(key.id, key.provider)
                    }}
                  >
                    <label>
                      Replacement key
                      <input
                        type="password"
                        autoComplete="new-password"
                        minLength={10}
                        maxLength={2048}
                        required
                        value={rotationSecret}
                        onChange={(event) => setRotationSecret(event.currentTarget.value)}
                      />
                    </label>
                    <button
                      className="primary-button"
                      type="submit"
                      disabled={busyAction === key.id}
                    >
                      Save replacement
                    </button>
                  </form>
                )}
              </article>
            ))}
          {dashboard?.keys.filter((key) => key.provider === 'gemini').length === 0 && (
            <p className="setting-description">No Gemini keys stored on this device.</p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="compatible-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">COMPATIBLE API</p>
            <h2 id="compatible-heading">OpenAI-compatible provider</h2>
          </div>
          <span className="setting-description">Credentials encrypted by Windows safeStorage</span>
        </div>
        <p className="compatible-terms-note">
          Free tiers may log or use prompts. Read the provider&apos;s terms before sending anything
          private.
        </p>
        <form
          className="compatible-endpoint-form"
          onSubmit={(event) => void saveCompatibleEndpoint(event)}
        >
          <label>
            Base URL
            <input
              type="url"
              maxLength={2048}
              required
              value={compatibleEndpointUrl}
              onChange={(event) => {
                setCompatibleEndpointUrl(event.currentTarget.value)
                setOriginChangeConfirmed(false)
              }}
              placeholder="https://provider-host.example/v1"
            />
          </label>
          <label>
            Model ID
            <input
              maxLength={128}
              required
              value={compatibleModelId}
              onChange={(event) => setCompatibleModelId(event.currentTarget.value)}
              list="compatible-model-options"
            />
            <datalist id="compatible-model-options">
              {compatibleModelChoices.map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </label>
          <p className="compatible-host-preview">
            Resolved host:{' '}
            <strong>
              {endpointDraft ? safeProviderText(endpointDraft.host, 255) : 'Enter a valid URL'}
            </strong>
          </p>
          {originChanged && (
            <label className="compatible-origin-confirmation">
              <input
                type="checkbox"
                checked={originChangeConfirmed}
                onChange={(event) => setOriginChangeConfirmed(event.currentTarget.checked)}
              />
              Changing the origin deletes the stored key. I understand it must be re-entered.
            </label>
          )}
          <label className="compatible-origin-confirmation">
            <input
              type="checkbox"
              checked={compatibleFreeNotBilled}
              onChange={(event) => setCompatibleFreeNotBilled(event.currentTarget.checked)}
            />
            This provider is free / not billed. This is separate from entering a price estimate.
          </label>
          {!compatibleFreeNotBilled && (
            <div className="compatible-price-fields">
              <label>
                Input price per million tokens (USD)
                <input
                  type="number"
                  min="0.000001"
                  max="1000"
                  step="0.000001"
                  required
                  value={compatibleInputPrice}
                  onChange={(event) => setCompatibleInputPrice(event.currentTarget.value)}
                />
              </label>
              <label>
                Output price per million tokens (USD)
                <input
                  type="number"
                  min="0.000001"
                  max="1000"
                  step="0.000001"
                  required
                  value={compatibleOutputPrice}
                  onChange={(event) => setCompatibleOutputPrice(event.currentTarget.value)}
                />
              </label>
            </div>
          )}
          <p className="setting-description">
            Enter your provider&apos;s rates as user-entered estimates. Estimates are used for
            budget enforcement. The provider may charge differently.
          </p>
          <div className="compatible-form-actions">
            <button
              className="primary-button"
              type="submit"
              disabled={
                busyAction === 'compatible-endpoint' || (originChanged && !originChangeConfirmed)
              }
            >
              Save endpoint
            </button>
            {compatibleEndpoint && (
              <button
                className="secondary-button"
                type="button"
                disabled={busyAction === 'compatible-endpoint'}
                onClick={async () => {
                  setBusyAction('compatible-endpoint')
                  setCompatibleError('')
                  try {
                    await window.orbit.gateway.clearCompatibleEndpoint()
                    setCompatibleEndpoint(null)
                    setCompatibleEndpointUrl('')
                    setCompatibleModelId('')
                    setCompatibleFreeNotBilled(false)
                    setCompatibleInputPrice('')
                    setCompatibleOutputPrice('')
                    setCompatibleModelChoices([])
                    setCompatibleNotice('Endpoint removed. Compatible provider keys were revoked.')
                    await refreshDashboard()
                    await refreshProviderConsents()
                  } catch (clearError: unknown) {
                    setCompatibleError(errorMessage(clearError))
                  } finally {
                    setBusyAction('')
                  }
                }}
              >
                Remove endpoint
              </button>
            )}
          </div>
        </form>
        {compatibleError && (
          <p className="error-message" role="alert">
            {compatibleError}
          </p>
        )}
        {compatibleNotice && (
          <p className="setting-description" role="status">
            {compatibleNotice}
          </p>
        )}

        <h3 className="compatible-subheading">Provider key</h3>
        <form
          className="key-entry-form compatible-key-entry"
          onSubmit={(event) => void addCompatibleKey(event)}
        >
          <label>
            Label
            <input
              value={compatibleKeyLabel}
              onChange={(event) => setCompatibleKeyLabel(event.currentTarget.value)}
              maxLength={64}
              required
              disabled={!compatibleEndpoint}
            />
          </label>
          <label>
            API key (write-only)
            <input
              type="password"
              autoComplete="new-password"
              value={compatibleSecret}
              onChange={(event) => setCompatibleSecret(event.currentTarget.value)}
              minLength={10}
              maxLength={2048}
              required
              disabled={!compatibleEndpoint}
            />
          </label>
          <button
            className="primary-button"
            type="submit"
            disabled={!compatibleEndpoint || busyAction === 'add-compatible-key'}
          >
            {busyAction === 'add-compatible-key' ? 'Saving…' : 'Add key'}
          </button>
        </form>
        <p className="setting-description key-hint">
          Keys start disabled. Set a budget if applicable, validate the key manually, then enable
          it. Changing the endpoint origin removes the stored secret.
        </p>
        {compatibleKeyError && (
          <p className="error-message" role="alert">
            {compatibleKeyError}
          </p>
        )}
        <div className="key-list">
          {compatibleKeys.map((key) => (
            <article className="key-card" key={key.id}>
              <div className="key-card-heading">
                <div>
                  <h3>{key.label}</h3>
                  <p className="setting-description">
                    {key.maskedKey} · {key.origin ?? 'Origin unavailable'} · Added{' '}
                    {new Date(key.createdAt).toLocaleDateString()}
                  </p>
                </div>
                <span className={`health-pill ${key.health}`}>{key.health}</span>
              </div>
              <div className="key-metadata">
                <span>
                  Status <strong>{key.status}</strong>
                </span>
                <span>
                  This month <strong>{formatDollars(key.monthSpendNanoUsd)}</strong>
                </span>
              </div>
              <div className="key-actions">
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() =>
                    void updateKey(
                      key.id,
                      () => window.orbit.gateway.validateKey(key.id),
                      key.provider
                    )
                  }
                >
                  Validate
                </button>
                <label className="budget-input">
                  Monthly limit (USD)
                  <input
                    type="number"
                    min="0"
                    max="10000"
                    step="0.01"
                    value={budgetInputs[key.id] ?? '0.00'}
                    disabled={key.status === 'revoked'}
                    onChange={(event) => {
                      const value = event.currentTarget.value
                      setBudgetInputs((current) => ({ ...current, [key.id]: value }))
                    }}
                  />
                </label>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() => void saveBudget(key)}
                >
                  Save limit
                </button>
                <button
                  className={key.status === 'enabled' ? 'secondary-button' : 'primary-button'}
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() =>
                    void updateKey(
                      key.id,
                      () => window.orbit.gateway.setKeyEnabled(key.id, key.status !== 'enabled'),
                      key.provider
                    )
                  }
                >
                  {key.status === 'enabled' ? 'Disable' : 'Enable'}
                </button>
                <button
                  className="danger-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() => void revokeKey(key)}
                >
                  Revoke
                </button>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={busyAction === key.id || key.status === 'revoked'}
                  onClick={() => {
                    setRotationKeyId(rotationKeyId === key.id ? null : key.id)
                    setRotationSecret('')
                  }}
                >
                  Rotate
                </button>
              </div>
              {rotationKeyId === key.id && (
                <form
                  className="rotation-form"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void rotateKey(key.id, key.provider)
                  }}
                >
                  <label>
                    Replacement key
                    <input
                      type="password"
                      autoComplete="new-password"
                      minLength={10}
                      maxLength={2048}
                      required
                      value={rotationSecret}
                      onChange={(event) => setRotationSecret(event.currentTarget.value)}
                    />
                  </label>
                  <button className="primary-button" type="submit" disabled={busyAction === key.id}>
                    Save replacement
                  </button>
                </form>
              )}
            </article>
          ))}
          {dashboard && compatibleKeys.length === 0 && (
            <p className="setting-description">
              No compatible-provider keys stored on this device.
            </p>
          )}
        </div>

        <div className="compatible-connection">
          <h3 className="compatible-subheading">Manual connection checks</h3>
          <p className="setting-description">
            These actions run only when you click. Test connection sends a tiny fixed prompt and may
            count against usage.
          </p>
          <label>
            Key for model list and test
            <select
              value={compatibleTestKeyId}
              onChange={(event) => setCompatibleTestKeyId(event.currentTarget.value)}
              disabled={currentOriginKeys.length === 0}
            >
              <option value="">Select a key</option>
              {currentOriginKeys.map((key) => (
                <option key={key.id} value={key.id}>
                  {safeProviderText(key.label, 64)} ({key.status}, {key.health})
                </option>
              ))}
            </select>
          </label>
          <div className="compatible-form-actions">
            <button
              className="secondary-button"
              type="button"
              disabled={
                !compatibleTestKeyId || !compatibleEndpoint || busyAction !== '' || originChanged
              }
              onClick={() => void listCompatibleModels()}
            >
              {busyAction === 'compatible-models' ? 'Loading models…' : 'Load model list'}
            </button>
            <button
              className="secondary-button"
              type="button"
              disabled={
                !compatibleTestKeyId || !compatibleEndpoint || busyAction !== '' || originChanged
              }
              onClick={() => void testCompatibleConnection()}
            >
              {busyAction === 'compatible-test' ? 'Testing…' : 'Test connection'}
            </button>
          </div>
          {compatibleTestResult && (
            <p className="setting-description" role="status">
              {compatibleTestResult}
            </p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="cost-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">USAGE / ESTIMATED</p>
            <h2 id="cost-heading">Cost overview</h2>
          </div>
          <span className="setting-description">Current month · USD</span>
        </div>
        <div className="cost-groups">
          <CostGroup title="By provider" items={dashboard?.costByProvider ?? []} />
          <CostGroup title="By tool" items={dashboard?.costByTool ?? []} />
          <CostGroup title="By key" items={dashboard?.costByKey ?? []} />
        </div>
        <div className="daily-costs" aria-label="Daily estimated cost, last 14 days">
          {(dashboard?.dailyCosts ?? []).map((day) => {
            const maxCost = Math.max(
              1,
              ...(dashboard?.dailyCosts.map((item) => item.costNanoUsd) ?? [])
            )
            return (
              <div
                className="daily-cost"
                key={day.date}
                title={`${day.date}: ${formatDollars(day.costNanoUsd, 6)}`}
              >
                <span style={{ height: `${Math.max(4, (day.costNanoUsd / maxCost) * 100)}%` }} />
                <small>{day.date.slice(5)}</small>
              </div>
            )
          })}
          {dashboard?.dailyCosts.length === 0 && (
            <p className="setting-description">
              Request costs will appear here after the first call.
            </p>
          )}
        </div>
      </section>

      <section className="settings-section" aria-labelledby="requests-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">OBSERVABILITY</p>
            <h2 id="requests-heading">Recent requests</h2>
          </div>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void refreshDashboard()}
          >
            Refresh
          </button>
        </div>
        <div className="request-table-wrap">
          <table className="request-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Provider / model</th>
                <th>Status</th>
                <th>Usage basis</th>
                <th>Tokens</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {dashboard?.requests.map((request) => (
                <tr key={request.id}>
                  <td>{new Date(request.createdAt).toLocaleTimeString()}</td>
                  <td>
                    {request.provider} · {request.model}
                  </td>
                  <td>
                    {formatStatus(request.status)}
                    {request.errorCode ? ` · ${formatStatus(request.errorCode)}` : ''}
                  </td>
                  <td>
                    {request.usageSource === 'estimate'
                      ? 'Estimated usage'
                      : 'Provider-reported usage'}
                    {request.provider === 'openai-compatible' ? ', user-entered rate estimate' : ''}
                  </td>
                  <td>
                    {request.inputTokens.toLocaleString()} / {request.outputTokens.toLocaleString()}
                    {request.usageSource === 'estimate' && (
                      <span className="request-estimate">Estimate</span>
                    )}
                  </td>
                  <td>
                    {request.notBilledByProvider
                      ? 'Not billed by this provider'
                      : formatDollars(request.costNanoUsd, 6)}
                    {request.usageSource === 'estimate' && (
                      <span className="request-estimate">Estimate</span>
                    )}
                  </td>
                </tr>
              ))}
              {dashboard?.requests.length === 0 && (
                <tr>
                  <td colSpan={6}>No requests recorded yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  )
}

function CostGroup({
  title,
  items
}: {
  title: string
  items: Array<{
    id: string
    label: string
    costNanoUsd: number
    notBilledByProvider?: boolean
  }>
}): React.JSX.Element {
  return (
    <div className="cost-group">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="setting-description">No cost recorded</p>
      ) : (
        items.map((item) => (
          <div className="cost-row" key={item.id}>
            <span>{item.label}</span>
            <strong>
              {item.notBilledByProvider
                ? 'Not billed by this provider'
                : formatDollars(item.costNanoUsd, 6)}
            </strong>
          </div>
        ))
      )}
    </div>
  )
}

export default Gateway
