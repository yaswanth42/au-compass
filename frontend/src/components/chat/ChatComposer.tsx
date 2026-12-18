import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowUp,
  FileText,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  X,
} from 'lucide-react';
import type { SupportedLanguage } from '../../types/conversation';
import './ChatComposer.css';

interface SelectedFileItem {
  id: string;
  file: File;
}

type VoiceStatus =
  | 'idle'
  | 'requesting'
  | 'recording'
  | 'unsupported'
  | 'denied';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence?: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

export interface ChatComposerProps {
  isGenerating: boolean;
  selectedLanguage?: SupportedLanguage;
  onSubmitQuery: (query: string, attachmentNames: string[]) => void;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function ChatComposer({
  isGenerating,
  selectedLanguage = 'EN',
  onSubmitQuery,
}: ChatComposerProps) {
  const [query, setQuery] = useState<string>('');
  const [attachments, setAttachments] = useState<SelectedFileItem[]>([]);
  const [validationNotice, setValidationNotice] = useState<string | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>('idle');
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const voiceBaseQueryRef = useRef<string>('');
  const finalTranscriptRef = useRef<string>('');
  const processedResultIdxRef = useRef<number>(0);

  const isEmpty = query.trim().length === 0;
  const canSubmit = !isEmpty && !isGenerating;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    textarea.style.height = 'auto';
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 52), 180);
    textarea.style.height = `${nextHeight}px`;
  }, [query]);

  useEffect(() => {
    if (voiceStatus !== 'recording') {
      setRecordingSeconds(0);
      return;
    }

    const intervalId = window.setInterval(() => {
      setRecordingSeconds((prev) => prev + 1);
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, [voiceStatus]);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort?.();
        } catch {
          // Ignore cleanup errors
        }
        recognitionRef.current = null;
      }
    };
  }, []);

  const stopVoiceSession = (abort = false) => {
    if (recognitionRef.current) {
      try {
        if (abort && recognitionRef.current.abort) {
          recognitionRef.current.abort();
        } else {
          recognitionRef.current.stop();
        }
      } catch {
        // Ignore stop errors if recognition already ended
      }
      recognitionRef.current = null;
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) {
      return;
    }

    const nextItems: SelectedFileItem[] = Array.from(files).map(
      (file, index) => ({
        id: `${file.name}-${file.lastModified}-${index}`,
        file,
      }),
    );

    setAttachments((prev) => [...prev, ...nextItems]);
    event.target.value = '';
  };

  const handleRemoveAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const handleVoiceToggle = () => {
    if (isGenerating) {
      return;
    }

    if (voiceStatus === 'recording' || voiceStatus === 'requesting') {
      stopVoiceSession(false);
      setVoiceStatus('idle');
      return;
    }

    const speechWindow = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const SpeechCtor =
      speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;

    if (!SpeechCtor) {
      setVoiceStatus('unsupported');
      return;
    }

    setValidationNotice(null);
    setVoiceStatus('requesting');

    voiceBaseQueryRef.current = query.trim();
    finalTranscriptRef.current = '';
    processedResultIdxRef.current = 0;

    try {
      const recognition = new SpeechCtor();
      recognition.lang = selectedLanguage === 'HI' ? 'hi-IN' : 'en-IN';
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognition.onstart = () => {
        setVoiceStatus('recording');
      };

      recognition.onresult = (event) => {
        let interimText = '';
        const startIdx = Math.max(event.resultIndex ?? 0, processedResultIdxRef.current);

        for (let i = startIdx; i < event.results.length; i += 1) {
          const result = event.results[i];
          const text = result?.[0]?.transcript?.replace(/\s+/g, ' ').trim();
          if (!text) continue;

          if (result.isFinal) {
            // Prevent Chrome/Android duplicate phrase append
            const currentFinal = finalTranscriptRef.current;
            if (
              !currentFinal ||
              currentFinal.toLowerCase() !== text.toLowerCase() &&
                !currentFinal.toLowerCase().endsWith(` ${text.toLowerCase()}`)
            ) {
              finalTranscriptRef.current = currentFinal
                ? `${currentFinal} ${text}`
                : text;
            }
            processedResultIdxRef.current = i + 1;
          } else {
            interimText = interimText ? `${interimText} ${text}` : text;
          }
        }

        const composed = [
          voiceBaseQueryRef.current,
          finalTranscriptRef.current,
          interimText,
        ]
          .filter(Boolean)
          .join(' ');
        setQuery(composed);
      };

      recognition.onerror = (event) => {
        recognitionRef.current = null;
        if (event?.error === 'not-allowed' || event?.error === 'service-not-allowed') {
          setVoiceStatus('denied');
        } else if (event?.error === 'no-speech') {
          setVoiceStatus('idle');
          setValidationNotice('No speech was detected. Tap Voice and speak clearly near your mic.');
        } else if (event?.error && event.error !== 'aborted') {
          setVoiceStatus('idle');
          setValidationNotice('Voice recognition encountered a network or microphone issue.');
        } else {
          setVoiceStatus('idle');
        }
      };

      recognition.onend = () => {
        recognitionRef.current = null;
        const settled = [voiceBaseQueryRef.current, finalTranscriptRef.current]
          .filter(Boolean)
          .join(' ');
        if (settled) {
          setQuery(settled);
        }
        setVoiceStatus('idle');
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch {
      stopVoiceSession(true);
      setVoiceStatus('denied');
    }
  };

  const handleSubmit = () => {
    if (isGenerating) {
      return;
    }

    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      setValidationNotice('Please enter a question before sending.');
      return;
    }

    if (voiceStatus === 'recording' || voiceStatus === 'requesting') {
      stopVoiceSession(true);
      setVoiceStatus('idle');
    }

    const fileNames = attachments.map((item) => item.file.name);
    setValidationNotice(null);
    setQuery('');
    setAttachments([]);
    onSubmitQuery(trimmedQuery, fileNames);
    textareaRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      handleSubmit();
    }
  };

  return (
    <section
      className={`chat-composer${isGenerating ? ' chat-composer--disabled' : ''}`}
      aria-label="AU Compass conversational composer"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg"
        className="chat-composer__file-input"
        aria-label="Select files to attach"
        onChange={handleFileChange}
        disabled={isGenerating}
      />

      {attachments.length > 0 ? (
        <div
          className="chat-composer__attachments"
          aria-label="Selected attachments"
        >
          {attachments.map((item) => (
            <div key={item.id} className="chat-composer__file-chip">
              <FileText
                size={13}
                strokeWidth={2}
                className="chat-composer__file-icon"
                aria-hidden="true"
              />
              <span className="chat-composer__file-name" title={item.file.name}>
                {item.file.name}
              </span>
              <span className="chat-composer__file-size">
                {formatFileSize(item.file.size)}
              </span>
              <button
                type="button"
                className="chat-composer__file-remove"
                aria-label={`Remove ${item.file.name}`}
                title={`Remove ${item.file.name}`}
                disabled={isGenerating}
                onClick={() => handleRemoveAttachment(item.id)}
              >
                <X size={13} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {validationNotice ? (
        <div
          className="chat-composer__banner chat-composer__banner--warning"
          role="status"
          aria-live="polite"
        >
          <span className="chat-composer__banner-info">
            <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            <span>{validationNotice}</span>
          </span>
          <button
            type="button"
            className="chat-composer__banner-action"
            onClick={() => setValidationNotice(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {voiceStatus === 'requesting' ? (
        <div
          className="chat-composer__banner chat-composer__banner--recording"
          role="status"
          aria-live="polite"
        >
          <span className="chat-composer__banner-info">
            <Loader2
              size={14}
              strokeWidth={2}
              className="chat-composer__spinner"
              aria-hidden="true"
            />
            <span>Requesting microphone permission...</span>
          </span>
          <button
            type="button"
            className="chat-composer__banner-action"
            onClick={() => {
              stopVoiceSession(true);
              setVoiceStatus('idle');
            }}
          >
            Cancel
          </button>
        </div>
      ) : null}

      {voiceStatus === 'recording' ? (
        <div
          className="chat-composer__banner chat-composer__banner--recording"
          role="status"
          aria-live="polite"
        >
          <span className="chat-composer__banner-info">
            <span className="chat-composer__rec-dot" aria-hidden="true" />
            <span>
              Listening ({formatElapsed(recordingSeconds)}) &mdash; speak in
              English, Hindi, or Hinglish
            </span>
          </span>
          <button
            type="button"
            className="chat-composer__banner-action"
            onClick={() => {
              stopVoiceSession(false);
              setVoiceStatus('idle');
            }}
          >
            Stop
          </button>
        </div>
      ) : null}

      {voiceStatus === 'unsupported' || voiceStatus === 'denied' ? (
        <div
          className="chat-composer__banner chat-composer__banner--warning"
          role="status"
          aria-live="polite"
        >
          <span className="chat-composer__banner-info">
            <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            <span>
              {voiceStatus === 'unsupported'
                ? 'Voice recording is unavailable in this browser. Please type your question.'
                : 'Microphone access was denied or unavailable. Please type your question.'}
            </span>
          </span>
          <button
            type="button"
            className="chat-composer__banner-action"
            aria-label="Dismiss voice notice"
            onClick={() => setVoiceStatus('idle')}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <label htmlFor="au-compass-composer-input" className="sr-only">
        Ask AU Compass about banking products, services, charges and more
      </label>

      <textarea
        ref={textareaRef}
        id="au-compass-composer-input"
        className="chat-composer__textarea"
        rows={2}
        placeholder="Ask AU Compass about banking products, services, charges and more..."
        value={query}
        disabled={isGenerating}
        onChange={(event) => {
          setQuery(event.target.value);
          if (validationNotice && event.target.value.trim().length > 0) {
            setValidationNotice(null);
          }
        }}
        onKeyDown={handleKeyDown}
      />

      <div className="chat-composer__toolbar">
        <div className="chat-composer__group">
          <button
            type="button"
            className="chat-composer__action"
            aria-label="Attach document"
            title="Attach document (local preview)"
            disabled={isGenerating}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={16} strokeWidth={1.9} aria-hidden="true" />
            <span>Attach</span>
          </button>
        </div>

        <div className="chat-composer__group">
          <button
            type="button"
            className={`chat-composer__action${
              voiceStatus === 'recording' ? ' chat-composer__action--active' : ''
            }`}
            aria-label={
              voiceStatus === 'recording'
                ? 'Stop voice recording'
                : 'Voice input'
            }
            aria-pressed={voiceStatus === 'recording'}
            title={
              voiceStatus === 'recording'
                ? 'Stop microphone'
                : 'Start voice input'
            }
            disabled={isGenerating}
            onClick={handleVoiceToggle}
          >
            {voiceStatus === 'recording' ? (
              <MicOff size={16} strokeWidth={1.9} aria-hidden="true" />
            ) : (
              <Mic size={16} strokeWidth={1.9} aria-hidden="true" />
            )}
            <span>{voiceStatus === 'recording' ? 'Cancel' : 'Voice'}</span>
          </button>

          <button
            type="button"
            className="chat-composer__send"
            aria-label={isGenerating ? 'Generating response' : 'Send question'}
            title={
              isEmpty
                ? 'Enter a question to send'
                : 'Send question (Enter)'
            }
            disabled={!canSubmit}
            onClick={handleSubmit}
          >
            {isGenerating ? (
              <Loader2
                size={18}
                strokeWidth={2.2}
                className="chat-composer__spinner"
                aria-hidden="true"
              />
            ) : (
              <ArrowUp size={18} strokeWidth={2.2} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
