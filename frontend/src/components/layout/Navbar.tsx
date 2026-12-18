import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Languages,
  PanelLeftOpen,
  User,
} from 'lucide-react';
import compassEmblem from '../../assets/compass-emblem.svg';
import type { UserProfile } from '../../services/authService';
import type { SupportedLanguage } from '../../types/conversation';
import './Navbar.css';

function getProfileInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'AU';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

interface LanguageOption {
  code: SupportedLanguage;
  label: string;
  glyph: string;
}

const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { code: 'EN', label: 'English', glyph: 'Aa' },
  { code: 'HI', label: 'हिन्दी', glyph: 'अ' },
  { code: 'Hinglish', label: 'Hinglish', glyph: 'A·अ' },
];

export interface NavbarProps {
  selectedLanguage: SupportedLanguage;
  onSelectLanguage: (lang: SupportedLanguage) => void;
  onOpenMobileSidebar: () => void;
  currentUser: UserProfile | null;
  onOpenProfile: () => void;
}

export function Navbar({
  selectedLanguage,
  onSelectLanguage,
  onOpenMobileSidebar,
  currentUser,
  onOpenProfile,
}: NavbarProps) {
  const [langOpen, setLangOpen] = useState<boolean>(false);
  const utilitiesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!langOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (
        utilitiesRef.current &&
        !utilitiesRef.current.contains(event.target as Node)
      ) {
        setLangOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLangOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [langOpen]);

  return (
    <header className="navbar" aria-label="AU Compass header">
      <div className="navbar__left">
        <button
          type="button"
          className="navbar__sidebar-toggle"
          aria-label="Open chat history"
          title="Open chat history"
          onClick={onOpenMobileSidebar}
        >
          <PanelLeftOpen size={18} strokeWidth={1.9} aria-hidden="true" />
        </button>

        <div className="navbar__brand">
          <img
            src={compassEmblem}
            alt="AU Compass logo"
            className="navbar__logo"
            width={28}
            height={28}
          />
          <div className="navbar__brand-text">
            <span className="navbar__title">AU Compass</span>
            <span className="navbar__bank-tag">AU BANK</span>
          </div>
        </div>
      </div>

      <div className="navbar__utilities" ref={utilitiesRef}>
        <div className="navbar__popover-wrap">
          <button
            type="button"
            className={`lang-switcher__trigger${
              langOpen ? ' lang-switcher__trigger--open' : ''
            }`}
            aria-haspopup="listbox"
            aria-expanded={langOpen}
            aria-label={`Select language (current: ${selectedLanguage})`}
            title="Switch language"
            onClick={() => setLangOpen((prev) => !prev)}
          >
            <Languages
              size={16}
              strokeWidth={2}
              className="lang-switcher__icon"
              aria-hidden="true"
            />
            <span className="lang-switcher__code">{selectedLanguage}</span>
            <ChevronDown
              size={14}
              strokeWidth={2}
              className="lang-switcher__chevron"
              aria-hidden="true"
            />
          </button>

          <div
            className={`navbar__popover lang-switcher__menu${
              langOpen ? ' navbar__popover--open' : ''
            }`}
            role="listbox"
            aria-label="Language options"
          >
            {LANGUAGE_OPTIONS.map((option) => {
              const isActive = option.code === selectedLanguage;
              return (
                <button
                  key={option.code}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={`lang-switcher__option${
                    isActive ? ' lang-switcher__option--active' : ''
                  }`}
                  onClick={() => {
                    onSelectLanguage(option.code);
                    setLangOpen(false);
                  }}
                >
                  <span className="lang-switcher__option-main">
                    <span className="lang-switcher__glyph">{option.glyph}</span>
                    <span className="lang-switcher__label">{option.label}</span>
                  </span>
                  {isActive ? (
                    <Check
                      size={14}
                      strokeWidth={2.4}
                      className="lang-switcher__check"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          className={`navbar__profile${currentUser ? ' navbar__profile--signed-in' : ''}`}
          onClick={onOpenProfile}
          aria-label={currentUser ? `Workspace profile (${currentUser.full_name})` : 'Sign in or create account'}
          title={currentUser ? `Signed in as ${currentUser.full_name}` : 'Sign in / Create workspace account'}
        >
          {currentUser ? (
            <span aria-hidden="true">{getProfileInitials(currentUser.full_name)}</span>
          ) : (
            <User size={16} strokeWidth={2} aria-hidden="true" />
          )}
        </button>
      </div>
    </header>
  );
}
