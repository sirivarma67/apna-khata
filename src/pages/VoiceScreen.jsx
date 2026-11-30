import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import Icon from '../components/Icon.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import useApiData from '../hooks/useApiData.js';
import { api, getApiError, searchCustomers } from '../services/api.js';
import { formatCurrency } from '../utils/formatCurrency.js';
import { getSpeechLocale, parseTransactionCommand } from '../services/transactionParser.js';
import { findCustomerCandidate, parseCustomerCommand } from '../services/customerVoiceParser.js';
import useTranslation from '../i18n/useTranslation.js';

function todayISO() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

export default function VoiceScreen() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const customerHint = searchParams.get('customer') || '';
  const { user } = useAuth();
  const { language, t } = useTranslation();
  const { data: customerData, loading: customersLoading, error: customersError, refetch: refetchCustomers } = useApiData('/customers', { customers: [] });
  const customers = customerData?.customers || [];
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState(null);
  const [customerId, setCustomerId] = useState('');
  const [amount, setAmount] = useState('');
  const [type, setType] = useState('unknown');
  const [transactionDate, setTransactionDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedTransaction, setSavedTransaction] = useState(null);
  const [manualInput, setManualInput] = useState('');
  const [voiceStatus, setVoiceStatus] = useState('idle');
  const recognitionRef = useRef(null);
  const speechTimersRef = useRef({ silence: null, maximum: null, process: null, restart: null });
  const listeningRef = useRef(false);
  const transcriptRef = useRef('');
  const confidenceRef = useRef(null);
  const stoppingRef = useRef(false);
  const finishListeningRef = useRef(null);
  const speechAvailable = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);

  useEffect(() => () => {
    stoppingRef.current = true;
    listeningRef.current = false;
    try {
      recognitionRef.current?.stop();
    } catch (stopError) {
      if (stopError.name !== 'InvalidStateError') throw stopError;
    }
    Object.values(speechTimersRef.current).forEach((timer) => clearTimeout(timer));
  }, []);

  const persistTransaction = async (details) => {
    setSaving(true);
    setVoiceStatus('processing');
    try {
      const { data } = await api.post('/transactions', {
        customerId: details.customerId,
        amount: Number(details.amount),
        type: details.type,
        transactionDate: details.transactionDate,
        dueDate: details.type === 'credit' ? details.dueDate : null,
        voiceInput: details.voiceInput,
        detectedLanguage: details.detectedLanguage,
        confirmed: true,
      });
      setSavedTransaction(data.transaction);
      setPreview(null);
      setVoiceStatus('saved');
      return true;
    } catch (requestError) {
      setError(getApiError(requestError, language));
      setVoiceStatus('idle');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const reviewCommand = async (spokenText) => {
    setTranscript(spokenText);
    setError('');
    setMessage('');
    setSavedTransaction(null);
    if (spokenText.trim().split(/\s+/).filter(Boolean).length < 2) {
      setError(t('voice.fullCommandRequired'));
      setVoiceStatus('idle');
      return;
    }
    const parsed = parseTransactionCommand(spokenText, customers);
    if (parsed.intent === 'reports') {
      navigate('/reports');
      return;
    }
    if (parsed.intent === 'dues') {
      navigate('/customers?filter=due');
      return;
    }
    const customerAction = parseCustomerCommand(spokenText);
    const isCompleteCreditCommand = customerAction?.intent === 'add'
      && parsed.customerId
      && parsed.amount
      && parsed.type === 'credit'
      && !parsed.needsReview;
    if (customerAction && !isCompleteCreditCommand) {
      if (customerAction.intent === 'add') {
        setVoiceStatus('processing');
        try {
          const { data } = await api.post('/customers', {
            name: customerAction.name,
            phone: '',
            address: '',
            voiceCreated: true,
          });
          refetchCustomers();
          setMessage(data.alreadyExists
            ? t('customers.customerAlreadyExists', { name: data.customer.name })
            : t('customers.customerAdded'));
        } catch (requestError) {
          setError(getApiError(requestError, language));
        } finally {
          setVoiceStatus('idle');
        }
        return;
      }
      if (customerAction.intent === 'find') {
        let match;
        try {
          const results = await searchCustomers(customerAction.name);
          match = findCustomerCandidate(customerAction.name, results);
        } catch (requestError) {
          setError(getApiError(requestError, language));
          setVoiceStatus('idle');
          return;
        }
        if (!match) {
          setError(t('customers.noMatch'));
          setVoiceStatus('idle');
          return;
        }
        navigate(`/customers/${match.customer.id}`, { state: { notice: t('customers.searchCompleted') } });
        return;
      }
      if (customerAction.intent === 'edit' || customerAction.intent === 'delete') {
        navigate(`/customers?command=${encodeURIComponent(spokenText)}`);
        return;
      }
    }
    if (parsed.intent === 'customer' && parsed.customerId) {
      navigate(`/customers/${parsed.customerId}`);
      return;
    }
    const hintedCustomer = customers.find((customer) => customer.id === customerHint);
    setPreview(parsed);
    setCustomerId(parsed.customerId || hintedCustomer?.id || '');
    setAmount(parsed.amount ? String(parsed.amount) : '');
    setType(parsed.type || 'unknown');
    setTransactionDate(parsed.transactionDate || todayISO());
    setDueDate(parsed.dueDate || '');
    setEditing(false);
  };

  const toggleListening = () => {
    if (speechTimersRef.current.process || voiceStatus === 'processing') return;
    setError('');
    if (listeningRef.current) {
      finishListeningRef.current?.();
      return;
    }
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setMessage(t('errors.voiceUnavailable'));
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.lang = getSpeechLocale(language || user?.preferredLanguage);
    recognition.interimResults = true;
    recognition.continuous = true;
    transcriptRef.current = '';
    confidenceRef.current = null;
    stoppingRef.current = false;
    listeningRef.current = true;
    let speechActive = false;
    let transcriptPrefix = '';
    let sessionTranscript = '';

    const finishListening = () => {
      if (!listeningRef.current) return;
      stoppingRef.current = true;
      listeningRef.current = false;
      clearTimeout(speechTimersRef.current.silence);
      clearTimeout(speechTimersRef.current.maximum);
      clearTimeout(speechTimersRef.current.restart);
      speechTimersRef.current.restart = null;
      try {
        recognition.stop();
      } catch (stopError) {
        if (stopError.name !== 'InvalidStateError') throw stopError;
      }
      setListening(false);

      const text = transcriptRef.current.trim();
      const words = text.split(/\s+/).filter(Boolean);
      const lowConfidence = confidenceRef.current !== null && confidenceRef.current < 0.55;
      const incomplete = words.length < 2;
      setTranscript(text);
      setVoiceStatus('recognized');
      speechTimersRef.current.process = setTimeout(() => {
        speechTimersRef.current.process = null;
        if (!text || lowConfidence || incomplete) {
          setError(t('voice.fullCommandRequired'));
          setVoiceStatus('idle');
          return;
        }
        setVoiceStatus('processing');
        reviewCommand(text);
      }, 1000);
    };
    finishListeningRef.current = finishListening;

    const resetSilenceTimer = () => {
      clearTimeout(speechTimersRef.current.silence);
      if (!speechActive && transcriptRef.current) {
        speechTimersRef.current.silence = setTimeout(finishListening, 2000);
      }
    };

    const scheduleRecognitionRestart = () => {
      if (!listeningRef.current || stoppingRef.current || speechTimersRef.current.restart) return;
      speechTimersRef.current.restart = setTimeout(() => {
        speechTimersRef.current.restart = null;
        if (!listeningRef.current || stoppingRef.current) return;
        try {
          recognition.start();
        } catch (restartError) {
          if (restartError.name === 'InvalidStateError') {
            scheduleRecognitionRestart();
            return;
          }
          stoppingRef.current = true;
          listeningRef.current = false;
          clearTimeout(speechTimersRef.current.silence);
          clearTimeout(speechTimersRef.current.maximum);
          setListening(false);
          setError(restartError.name === 'NotAllowedError' ? t('errors.micBlocked') : t('errors.couldNotHear'));
        }
      }, 250);
    };

    recognition.onresult = (event) => {
      sessionTranscript = Array.from(event.results)
        .map((entry) => entry[0].transcript)
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!sessionTranscript) return;
      const current = sessionTranscript.toLocaleLowerCase();
      const prefix = transcriptPrefix.toLocaleLowerCase();
      transcriptRef.current = prefix && current.startsWith(prefix)
        ? sessionTranscript
        : [transcriptPrefix, sessionTranscript].filter(Boolean).join(' ');
      setTranscript(transcriptRef.current);
      const confidences = Array.from(event.results)
        .filter((entry) => entry.isFinal && Number.isFinite(entry[0].confidence) && entry[0].confidence > 0)
        .map((entry) => entry[0].confidence);
      if (confidences.length) confidenceRef.current = confidences.reduce((sum, value) => sum + value, 0) / confidences.length;
      resetSilenceTimer();
    };
    recognition.onspeechstart = () => {
      speechActive = true;
      clearTimeout(speechTimersRef.current.silence);
    };
    recognition.onspeechend = () => {
      speechActive = false;
      resetSilenceTimer();
    };
    recognition.onerror = (event) => {
      if (stoppingRef.current) return;
      if (event.error === 'no-speech') {
        speechActive = false;
        resetSilenceTimer();
        scheduleRecognitionRestart();
        return;
      }
      stoppingRef.current = true;
      listeningRef.current = false;
      clearTimeout(speechTimersRef.current.silence);
      clearTimeout(speechTimersRef.current.maximum);
      clearTimeout(speechTimersRef.current.restart);
      speechTimersRef.current.restart = null;
      setListening(false);
      setVoiceStatus('idle');
      setError(event.error === 'not-allowed'
        ? t('errors.micBlocked')
        : event.error === 'network'
          ? t('errors.network')
          : t('errors.couldNotHear'));
    };
    recognition.onstart = () => setListening(true);
    recognition.onend = () => {
      if (!listeningRef.current || stoppingRef.current) return;
      if (transcriptRef.current) transcriptPrefix = transcriptRef.current;
      sessionTranscript = '';
      speechActive = false;
      resetSilenceTimer();
      scheduleRecognitionRestart();
    };
    recognitionRef.current = recognition;
    setTranscript('');
    setListening(true);
    setVoiceStatus('listening');
    try {
      recognition.start();
      speechTimersRef.current.maximum = setTimeout(finishListening, 9000);
    } catch (recognitionError) {
      stoppingRef.current = true;
      listeningRef.current = false;
      setListening(false);
      setError(t('errors.micStart'));
    }
  };

  const saveTransaction = async (event) => {
    event.preventDefault();
    setError('');
    if (!customerId) {
      setError(t('errors.chooseCustomer'));
      return;
    }
    if (!Number.isSafeInteger(Number(amount)) || Number(amount) <= 0) {
      setError(t('errors.validAmount'));
      return;
    }
    if (type !== 'credit' && type !== 'payment') {
      setError(t('errors.chooseType'));
      return;
    }
    if (type === 'payment') {
      const customer = customers.find((record) => record.id === customerId);
      if (customer && Number(amount) > customer.balance) {
        setError(t('errors.paymentTooLarge', { name: customer.name, amount: formatCurrency(customer.balance) }));
        return;
      }
    }
    await persistTransaction({
      customerId,
      amount,
      type,
      transactionDate,
      dueDate,
      voiceInput: transcript,
      detectedLanguage: preview.detectedLanguage,
    });
  };

  const selectedCustomer = customers.find((customer) => customer.id === customerId);

  return (
    <div className="page voice-page">
      <Link className="back-link" to="/"><Icon name="back" size={19} /> {t('voice.back')}</Link>
      <section className="voice-screen-card">
        {!preview && !savedTransaction && (
          <>
            <span className="voice-screen-kicker"><Icon name="sparkles" size={15} /> {t('voice.kicker')}</span>
            <h1>{t('voice.title')}</h1>
            <p>{t('voice.intro')}</p>
            <button className={`big-mic${listening ? ' listening' : ''}`} type="button" onClick={toggleListening} aria-label={listening ? t('voice.stop') : t('voice.start')} disabled={customersLoading || Boolean(customersError)}>
              {listening && <span className="mic-ripple ripple-one" />}
              {listening && <span className="mic-ripple ripple-two" />}
              <Icon name={listening ? 'close' : 'mic'} size={42} />
            </button>
            <strong className="listening-label">{customersLoading ? t('voice.loadingCustomers') : listening ? t('voice.listening') : t('voice.tapMic')}</strong>
            <div className={`voice-wave${listening ? ' wave-active' : ''}`} aria-hidden="true">{Array.from({ length: 25 }, (_, index) => <i key={index} />)}</div>
            {transcript && <div className="recognized-text"><span>{t('voice.heard')}</span><p>“{transcript}”</p></div>}
            {voiceStatus === 'recognized' && <div className="voice-message" role="status">{t('voice.processing')}</div>}
            {voiceStatus === 'processing' && <div className="voice-message" role="status">{t('voice.processing')}</div>}
            <p className="voice-tip"><Icon name="info" size={16} /><span>{t('voice.tryExample')}</span></p>
            <details className="manual-command-details" open={!speechAvailable}>
              <summary>{speechAvailable ? t('voice.manualSummary') : t('voice.manualSummaryUnsupported')}</summary>
              <form className="manual-command" onSubmit={(event) => { event.preventDefault(); reviewCommand(manualInput); }}>
                <label htmlFor="manual-voice-command">{t('voice.command')}</label>
                <input id="manual-voice-command" value={manualInput} onInvalid={(event) => event.currentTarget.setCustomValidity(t('errors.couldNotHear'))} onInput={(event) => event.currentTarget.setCustomValidity('')} onChange={(event) => setManualInput(event.target.value)} placeholder={t('voice.commandPlaceholder')} required />
                <button className="button button-outline" type="submit">{t('voice.prepare')} <Icon name="arrow" size={16} /></button>
              </form>
            </details>
            {customersError && <div className="voice-message error-notice" role="alert">{customersError}<button className="text-button" type="button" onClick={refetchCustomers}>Try again</button></div>}
            {message && <div className="voice-message" role="status">{message}</div>}
            {error && <div className="voice-message error-notice" role="alert">{error}</div>}
            <p className="voice-safety">{t('voice.noSaveYet')}</p>
          </>
        )}

        {preview && (
          <form
            className="confirmation-form"
            onSubmit={saveTransaction}
            onInvalid={(event) => {
              const keys = {
                'voice-customer': 'errors.chooseCustomer',
                'voice-amount': 'errors.validAmount',
                'voice-date': 'errors.dateInvalid',
                'voice-due-date': 'errors.dueDateInvalid',
              };
              event.target.setCustomValidity(t(keys[event.target.id] || 'errors.generic'));
            }}
            onInput={(event) => event.target.setCustomValidity('')}
          >
            <span className="voice-screen-kicker"><Icon name="check" size={15} /> {t('voice.reviewKicker')}</span>
            <h1>{t('voice.reviewTitle')}</h1>
            <p>{t('voice.reviewIntro')}</p>
            <div className="confidence-line">
              <Icon name="info" size={16} />
              {preview.needsReview ? t('voice.lowConfidence') : t('voice.confidence', { percent: Math.round(preview.confidence * 100) })}
            </div>
            <div className="confirmation-original"><span>{t('voice.original')}</span><p>“{transcript}”</p></div>
            <div className="confirmation-fields">
              <label htmlFor="voice-customer">{t('voice.customer')}</label>
              <select id="voice-customer" value={customerId} disabled={!editing} required onChange={(event) => setCustomerId(event.target.value)}>
                <option value="">{t('voice.chooseCustomer')}</option>
                {customers.map((customer) => <option value={customer.id} key={customer.id}>{customer.name} · {customer.phone}</option>)}
              </select>

              <label htmlFor="voice-amount">{t('voice.amount')}</label>
              <div className="amount-input"><span>₹</span><input id="voice-amount" type="number" inputMode="numeric" min="1" step="1" required disabled={!editing} value={amount} onChange={(event) => setAmount(event.target.value)} placeholder={t('voice.amountPlaceholder')} /></div>

              <span className="field-label">{t('voice.transactionType')}</span>
              <div className="type-choices" role="group" aria-label={t('voice.transactionType')}>
                <button className={type === 'credit' ? 'selected credit-choice' : 'credit-choice'} type="button" disabled={!editing && type !== 'unknown'} aria-pressed={type === 'credit'} onClick={() => setType('credit')}>{t('voice.credit')}</button>
                <button className={type === 'payment' ? 'selected payment-choice' : 'payment-choice'} type="button" disabled={!editing && type !== 'unknown'} aria-pressed={type === 'payment'} onClick={() => setType('payment')}>{t('voice.payment')}</button>
                {type === 'unknown' && <span className="not-sure">{t('voice.notSure')}</span>}
              </div>

              <label htmlFor="voice-date">{t('voice.khataDate')}</label>
              <input id="voice-date" type="date" required disabled={!editing} value={transactionDate} onChange={(event) => setTransactionDate(event.target.value)} />

              {type === 'credit' && (
                <>
                  <label htmlFor="voice-due-date">{t('voice.dueDate')}</label>
                  <input id="voice-due-date" type="date" required disabled={!editing} value={dueDate} onChange={(event) => setDueDate(event.target.value)} />
                </>
              )}
            </div>
            {type === 'payment' && selectedCustomer && <p className="balance-hint">{t('voice.outstanding', { amount: formatCurrency(selectedCustomer.balance) })}</p>}
            {error && <p className="auth-error" role="alert">{error}</p>}
            <div className="confirmation-actions">
              <button className="button button-outline" type="button" onClick={() => { setPreview(null); setError(''); setTranscript(''); setVoiceStatus('idle'); }}>{t('voice.cancel')}</button>
              {editing
                ? <button className="button button-outline" type="button" onClick={() => setEditing(false)}>{t('voice.doneEditing')}</button>
                : <button className="button button-outline" type="button" onClick={() => setEditing(true)}>{t('voice.editDetails')}</button>}
              <button className="button button-primary" type="submit" disabled={saving}>{saving ? t('voice.saving') : t('voice.confirmSave')} <Icon name="check" size={17} /></button>
            </div>
          </form>
        )}

        {savedTransaction && (
          <div className="voice-success" role="status">
            <span className="success-check"><Icon name="check" size={35} /></span>
            <span className="voice-screen-kicker">{t('voice.successKicker')}</span>
            <h1>{t('voice.savedTitle')}</h1>
            <p>{t(savedTransaction.type === 'credit' ? 'voice.creditSaved' : 'voice.paymentSaved', { name: savedTransaction.customerName })}</p>
            <strong className="success-amount">{formatCurrency(savedTransaction.amount)}</strong>
            <div className="success-actions">
              <Link className="button button-outline" to={`/customers/${savedTransaction.customerId}`}>{t('voice.viewKhata')} <Icon name="arrow" size={16} /></Link>
              <button className="button button-primary" type="button" onClick={() => { setSavedTransaction(null); setTranscript(''); setMessage(t('voice.ready')); }}>{t('voice.addAnother')}</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
