import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import CustomerCard from '../components/CustomerCard/CustomerCard.jsx';
import CustomerFormModal from '../components/CustomerFormModal/CustomerFormModal.jsx';
import EmptyState from '../components/EmptyState/EmptyState.jsx';
import Icon from '../components/Icon.jsx';
import SearchBar from '../components/SearchBar/SearchBar.jsx';
import useApiData from '../hooks/useApiData.js';
import { api, getApiError, searchCustomers } from '../services/api.js';
import { daysRemaining, indiaTodayISO } from '../utils/khataDates.js';
import { getSpeechLocale } from '../services/transactionParser.js';
import { findCustomerCandidate, parseCustomerCommand } from '../services/customerVoiceParser.js';
import useTranslation from '../i18n/useTranslation.js';

export default function Customers() {
  const { language, t } = useTranslation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [suggestedName, setSuggestedName] = useState('');
  const [editingCustomer, setEditingCustomer] = useState(null);
  const [listening, setListening] = useState(false);
  const [manualCommand, setManualCommand] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [candidate, setCandidate] = useState(null);
  const [pendingAction, setPendingAction] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [voiceMessage, setVoiceMessage] = useState('');
  const [remoteSearch, setRemoteSearch] = useState(null);
  const [searchError, setSearchError] = useState('');
  const [searchParams, setSearchParams] = useSearchParams();
  const { data, loading, error, refetch } = useApiData('/customers', { customers: [] });
  const customers = data?.customers || [];
  const recognitionRef = useRef(null);
  const speechTimersRef = useRef({ silence: null, maximum: null, process: null, restart: null });
  const listeningRef = useRef(false);
  const processingRef = useRef(false);
  const transcriptRef = useRef('');
  const confidenceRef = useRef(null);
  const stoppingRef = useRef(false);
  const finishListeningRef = useRef(null);
  const handledCommandRef = useRef('');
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
  const dueOnly = searchParams.get('filter') === 'due';
  const pendingCommand = searchParams.get('command');
  const manualAddRequested = searchParams.get('manualAdd') === '1';
  const today = indiaTodayISO();
  const updateQuery = (value) => {
    setQuery(value);
    setRemoteSearch(null);
  };
  useEffect(() => {
    if (!manualAddRequested) return;
    setIsAdding(true);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete('manualAdd');
      return next;
    }, { replace: true });
  }, [manualAddRequested, setSearchParams]);

  useEffect(() => {
    const searchTerm = query.trim();
    setSearchError('');
    if (!searchTerm) return undefined;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const results = await searchCustomers(searchTerm);
        if (active) setRemoteSearch({ query, customers: results });
      } catch (requestError) {
        if (active) {
          setRemoteSearch(null);
          setSearchError(getApiError(requestError, language));
        }
      }
    }, 120);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, language]);

  const filtered = useMemo(
    () => (remoteSearch?.query === query ? remoteSearch.customers : customers).filter((customer) => {
      const normalizeSearch = (value) => String(value || '')
        .normalize('NFC')
        .toLocaleLowerCase()
        .replace(/[^\p{L}\p{N}+]+/gu, ' ')
        .trim();
      const searchText = normalizeSearch(`${customer.name} ${customer.phone} ${customer.address || ''}`);
      const searchQuery = normalizeSearch(query);
      const matchesQuery = !searchQuery || searchText.includes(searchQuery);
      const remaining = daysRemaining(customer.dueDate, today);
      const isDue = customer.balance > 0 && remaining !== null && remaining <= 1;
      return matchesQuery && (!dueOnly || isDue);
    }),
    [customers, query, dueOnly, today, remoteSearch],
  );

  const saveCustomer = async (customer) => {
    setSaving(true);
    setSaveError('');
    try {
      if (editingCustomer) await api.patch(`/customers/${editingCustomer.id}`, customer);
      else await api.post('/customers', customer);
      setIsAdding(false);
      setEditingCustomer(null);
      setSuggestedName('');
      await refetch();
      setVoiceMessage(editingCustomer ? t('customers.customerUpdated') : t('customers.customerAdded'));
    } catch (requestError) {
      setSaveError(getApiError(requestError, language));
    } finally {
      setSaving(false);
    }
  };

  const runAction = async (action, customer) => {
    setCandidate(null);
    setPendingAction(null);
    setVoiceError('');
    if (action.intent === 'find') {
      setQuery('');
      setSearchParams({});
      navigate(`/customers/${customer.id}`, { state: { notice: t('customers.searchCompleted') } });
      return;
    }
    if (action.intent === 'add') {
      navigate(`/customers/${customer.id}`, {
        state: { notice: t('customers.customerAlreadyExists', { name: customer.name }) },
      });
      return;
    }
    if (action.intent === 'edit') {
      setEditingCustomer(customer);
      setSuggestedName('');
      setIsAdding(true);
      return;
    }
    if (action.intent === 'delete') {
      if (!window.confirm(t('customers.deleteConfirm', { name: customer.name }))) return;
      try {
        await api.delete(`/customers/${customer.id}`);
        await refetch();
        setVoiceMessage(t('customers.customerDeleted'));
      } catch (requestError) {
        setVoiceError(getApiError(requestError, language));
      }
    }
  };

  const handleCustomerCommand = async (transcript) => {
    setVoiceError('');
    setVoiceMessage('');
    const action = parseCustomerCommand(transcript);
    if (!action) {
      setVoiceError(t('customers.commandUnclear'));
      return;
    }
    if (action.intent === 'find') {
      setVoiceMessage(t('customers.processing'));
      try {
        const results = await searchCustomers(action.name);
        const match = findCustomerCandidate(action.name, results);
        if (match) {
          setCandidate(match.customer);
          setPendingAction(action);
          return;
        }
      } catch (requestError) {
        setVoiceError(getApiError(requestError, language));
        return;
      }
      setVoiceError(t('customers.noMatch'));
      return;
    }
    const match = findCustomerCandidate(action.name, customers);
    if (match) {
      setCandidate(match.customer);
      setPendingAction(action);
      return;
    }
    if (action.intent === 'add') {
      setVoiceMessage(t('customers.processing'));
      try {
        const { data } = await api.post('/customers', {
          name: action.name,
          phone: '',
          address: '',
          voiceCreated: true,
        });
        await refetch();
        setVoiceMessage(data.alreadyExists
          ? t('customers.customerAlreadyExists', { name: data.customer.name })
          : t('customers.customerAdded'));
      } catch (requestError) {
        setVoiceError(getApiError(requestError, language));
        setVoiceMessage('');
      }
      return;
    }
    setVoiceError(t('customers.noMatch'));
  };

  useEffect(() => {
    if (!pendingCommand) {
      handledCommandRef.current = '';
      return;
    }
    if (loading || handledCommandRef.current === pendingCommand) return;
    handledCommandRef.current = pendingCommand;
    handleCustomerCommand(pendingCommand);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete('command');
      return next;
    }, { replace: true });
  }, [pendingCommand, loading, customers, setSearchParams]);

  const startListening = () => {
    if (speechTimersRef.current.process || processingRef.current) return;
    setVoiceError('');
    if (listeningRef.current) {
      finishListeningRef.current?.();
      return;
    }
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceError(t('customers.voiceUnsupported'));
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.lang = getSpeechLocale(language);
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
      const incomplete = words.length < 2 || /^(add|create|search|find|edit|update|delete|remove)$/i.test(text);
      setManualCommand(text);
      setVoiceMessage(text ? t('customers.recognizedWaiting', { text }) : '');
      speechTimersRef.current.process = setTimeout(async () => {
        speechTimersRef.current.process = null;
        setVoiceMessage('');
        if (!text || lowConfidence || incomplete) {
          setVoiceError(t('customers.fullCommandRequired'));
          return;
        }
        processingRef.current = true;
        try {
          await handleCustomerCommand(text);
        } finally {
          processingRef.current = false;
        }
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
          setVoiceError(restartError.name === 'NotAllowedError' ? t('errors.micBlocked') : t('errors.couldNotHear'));
        }
      }, 250);
    };

    recognition.onresult = (event) => {
      sessionTranscript = Array.from(event.results)
        .map((result) => result[0].transcript)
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
      setManualCommand(transcriptRef.current);
      const confidences = Array.from(event.results)
        .filter((result) => result.isFinal && Number.isFinite(result[0].confidence) && result[0].confidence > 0)
        .map((result) => result[0].confidence);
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
      setVoiceError(event.error === 'not-allowed'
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
    setListening(true);
    try {
      recognition.start();
      speechTimersRef.current.maximum = setTimeout(finishListening, 9000);
    } catch {
      stoppingRef.current = true;
      listeningRef.current = false;
      setListening(false);
      setVoiceError(t('errors.micStart'));
    }
  };

  return (
    <div className="page">
      <section className="page-heading-row">
        <div>
          <p className="eyebrow">{t('customers.eyebrow')}</p>
          <h1>{t('nav.customers')} <span className="count-pill">{loading ? '…' : customers.length}</span></h1>
          <p className="welcome-subtitle">{t('customers.subtitle')}</p>
        </div>
        <button className="button button-primary desktop-add" type="button" onClick={startListening}>
          <Icon name="mic" size={18} /> {t('customers.startVoice')}
        </button>
      </section>
      <section className="panel customers-voice-panel">
        <div>
          <h2>{t('customers.voiceTitle')}</h2>
          <p>{t('customers.voiceHelp')}</p>
        </div>
        <button className={`voice-cta customer-voice-cta${listening ? ' listening' : ''}`} type="button" onClick={startListening} aria-label={listening ? t('customers.stopVoice') : t('customers.startVoice')} aria-pressed={listening}>
          <span className="voice-cta-icon"><Icon name={listening ? 'close' : 'mic'} size={29} /></span>
          <span className="voice-cta-copy"><strong>{listening ? t('customers.listening') : t('customers.startVoice')}</strong><small>{t('customers.voiceHelp')}</small></span>
        </button>
        {voiceError && <p className="form-error" role="alert">{voiceError}</p>}
        {voiceMessage && <p className="voice-message" role="status">{voiceMessage}</p>}
        {candidate && pendingAction && (
          <div className="customer-match-confirmation" role="group" aria-label={t('voice.confirmMatch')}>
            <p>{t('customers.matchQuestion', { name: candidate.name })}</p>
            <div className="modal-actions">
              <button className="button button-primary" type="button" onClick={() => runAction(pendingAction, candidate)}>
                {t(pendingAction.intent === 'delete' ? 'customers.matchDelete' : pendingAction.intent === 'edit' ? 'customers.matchEdit' : 'customers.matchYes')}
              </button>
              <button className="button button-outline" type="button" onClick={() => {
                const action = pendingAction;
                const name = action.name;
                setCandidate(null);
                setPendingAction(null);
                if (action.intent === 'add') {
                  setEditingCustomer(null);
                  setSuggestedName(name);
                  setIsAdding(true);
                } else setVoiceError(t('customers.noMatch'));
              }}>{t(pendingAction.intent === 'add' ? 'customers.matchAddNo' : 'customers.matchNo')}</button>
            </div>
          </div>
        )}
        <details className="manual-command-details">
          <summary>{speechAvailable ? t('customers.voiceFallback') : t('customers.voiceUnsupported')}</summary>
          <form className="manual-command" onSubmit={(event) => { event.preventDefault(); handleCustomerCommand(manualCommand); }}>
            <label htmlFor="customer-voice-command">{t('voice.command')}</label>
            <input id="customer-voice-command" value={manualCommand} onInvalid={(event) => event.currentTarget.setCustomValidity(t('customers.commandUnclear'))} onInput={(event) => event.currentTarget.setCustomValidity('')} onChange={(event) => setManualCommand(event.target.value)} placeholder={t('customers.commandPlaceholder')} required />
            <button className="button button-outline" type="submit">{t('customers.runCommand')} <Icon name="arrow" size={16} /></button>
          </form>
          <button className="button button-outline" type="button" onClick={() => { setEditingCustomer(null); setSuggestedName(''); setIsAdding(true); }}><Icon name="plus" size={16} /> {t('customers.manualAdd')}</button>
        </details>
      </section>
      <div className="customers-toolbar">
        <details className="manual-search-details">
          <summary>{t('customers.searchManual')}</summary>
          <SearchBar value={query} onChange={updateQuery} placeholder={t('customers.search')} />
        </details>
        <button className={`filter-button${dueOnly ? ' filter-active' : ''}`} type="button" aria-label={dueOnly ? t('customers.showAll') : t('customers.showDues')} aria-pressed={dueOnly} onClick={() => setSearchParams(dueOnly ? {} : { filter: 'due' })}><Icon name="calendar" size={18} /></button>
        <span className="customer-count">{t('customers.count', { count: filtered.length })}</span>
      </div>
      {error && <div className="inline-notice" role="alert">{error}<button className="text-button" type="button" onClick={refetch}>{t('common.tryAgain')}</button></div>}
      {searchError && <div className="inline-notice error-notice" role="alert">{searchError}</div>}
      {loading ? (
        <div className="loading-inline" role="status">{t('customers.loading')}</div>
      ) : filtered.length ? (
        <div className="customer-grid">{filtered.map((customer) => <CustomerCard key={customer.id} customer={customer} />)}</div>
      ) : (
        <EmptyState title={query || dueOnly ? t('customers.noResults') : t('customers.empty')} message={query || dueOnly ? t('customers.noResultsMessage') : t('customers.emptyMessage')} />
      )}
      <button className="floating-add" type="button" aria-label={t('customers.startVoice')} onClick={startListening}>
        <Icon name="mic" size={24} /><span>{t('customers.startVoice')}</span>
      </button>
      {isAdding && <CustomerFormModal initialCustomer={editingCustomer} suggestedName={suggestedName} onClose={() => { setIsAdding(false); setEditingCustomer(null); }} onSubmit={saveCustomer} saving={saving} error={saveError} />}
    </div>
  );
}
