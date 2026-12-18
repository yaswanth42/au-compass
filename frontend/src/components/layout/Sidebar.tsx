import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  History,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import type { Conversation, ConversationGroup } from '../../types/conversation';
import './Sidebar.css';

const CONVERSATION_GROUPS: readonly ConversationGroup[] = [
  'Today',
  'Yesterday',
  'Previous 7 days',
  'Older',
];

export interface SidebarProps {
  conversations: Conversation[];
  activeConversationId: string | null;
  samplesHidden: boolean;
  desktopCollapsed: boolean;
  mobileOpen: boolean;
  onToggleDesktop: () => void;
  onCloseMobile: () => void;
  onSelectConversation: (conversationId: string) => void;
  onNewChat: () => void;
  onClearSamples: () => void;
  onRestoreSamples: () => void;
  onRenameConversation: (conversationId: string, nextTitle: string) => void;
  onTogglePinConversation: (conversationId: string) => void;
  onToggleArchiveConversation: (conversationId: string) => void;
  onDeleteConversation: (conversationId: string) => void;
}

export function Sidebar({
  conversations,
  activeConversationId,
  samplesHidden,
  desktopCollapsed,
  mobileOpen,
  onToggleDesktop,
  onCloseMobile,
  onSelectConversation,
  onNewChat,
  onClearSamples,
  onRestoreSamples,
  onRenameConversation,
  onTogglePinConversation,
  onToggleArchiveConversation,
  onDeleteConversation,
}: SidebarProps) {
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 1024 : false,
  );
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState<string>('');
  const [showArchived, setShowArchived] = useState<boolean>(false);
  const sidebarRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 1024px)');
    const updateMatch = () => setIsMobileViewport(mediaQuery.matches);
    updateMatch();
    mediaQuery.addEventListener('change', updateMatch);
    return () => mediaQuery.removeEventListener('change', updateMatch);
  }, []);

  useEffect(() => {
    if (!mobileOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseMobile();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen, onCloseMobile]);

  useEffect(() => {
    if (!openMenuId) return;

    const handleOutside = (event: MouseEvent) => {
      if (sidebarRef.current && !sidebarRef.current.contains(event.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenMenuId(null);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [openMenuId]);

  const isCollapsedView = desktopCollapsed && !isMobileViewport;
  const hasAnySamplesVisible = conversations.some((conv) => conv.isSample);

  const pinnedItems = conversations.filter((c) => c.pinned && !c.archived);
  const activeItems = conversations.filter((c) => !c.pinned && !c.archived);
  const archivedItems = conversations.filter((c) => c.archived);

  const startRename = (chat: Conversation) => {
    setOpenMenuId(null);
    setEditingId(chat.id);
    setEditTitle(chat.title);
  };

  const commitRename = (chatId: string) => {
    if (editTitle.trim()) {
      onRenameConversation(chatId, editTitle.trim());
    }
    setEditingId(null);
    setEditTitle('');
  };

  const renderConversationRow = (chat: Conversation) => {
    const isActive = chat.id === activeConversationId;
    const isMenuOpen = openMenuId === chat.id;
    const isEditing = editingId === chat.id;

    return (
      <li key={chat.id} className={`sidebar__row${isMenuOpen ? ' sidebar__row--menu-open' : ''}`}>
        {isEditing ? (
          <form
            className="sidebar__rename-form"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              commitRename(chat.id);
            }}
          >
            <input
              type="text"
              className="sidebar__rename-input"
              value={editTitle}
              autoFocus
              aria-label="Rename conversation"
              onChange={(e) => setEditTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setEditingId(null);
                }
              }}
              onBlur={() => commitRename(chat.id)}
            />
          </form>
        ) : (
          <button
            type="button"
            className={`sidebar__item${isActive ? ' sidebar__item--active' : ''}`}
            aria-current={isActive ? 'true' : undefined}
            title={chat.title}
            onClick={() => {
              setOpenMenuId(null);
              onSelectConversation(chat.id);
              onCloseMobile();
            }}
          >
            {chat.pinned ? (
              <Pin
                size={14}
                strokeWidth={2}
                className="sidebar__item-icon sidebar__item-icon--pinned"
                aria-hidden="true"
              />
            ) : (
              <MessageSquare
                size={15}
                strokeWidth={1.85}
                className="sidebar__item-icon"
                aria-hidden="true"
              />
            )}
            <span className="sidebar__item-text">
              <span className="sidebar__item-title">{chat.title}</span>
              <span className="sidebar__item-meta">{chat.timestamp}</span>
            </span>
          </button>
        )}

        {!isEditing ? (
          <div className="sidebar__row-actions">
            <button
              type="button"
              className={`sidebar__more-btn${isMenuOpen ? ' sidebar__more-btn--open' : ''}`}
              aria-label={`Chat options for ${chat.title}`}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              title="More options"
              onClick={(e) => {
                e.stopPropagation();
                setOpenMenuId((prev) => (prev === chat.id ? null : chat.id));
              }}
            >
              <MoreHorizontal size={15} strokeWidth={2} aria-hidden="true" />
            </button>

            {isMenuOpen ? (
              <div
                className="sidebar__context-menu"
                role="menu"
                aria-label={`Actions for ${chat.title}`}
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar__menu-item"
                  onClick={() => startRename(chat)}
                >
                  <Pencil size={13} aria-hidden="true" />
                  <span>Rename</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar__menu-item"
                  onClick={() => {
                    onTogglePinConversation(chat.id);
                    setOpenMenuId(null);
                  }}
                >
                  {chat.pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                  <span>{chat.pinned ? 'Unpin' : 'Pin'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar__menu-item"
                  onClick={() => {
                    onToggleArchiveConversation(chat.id);
                    setOpenMenuId(null);
                  }}
                >
                  {chat.archived ? (
                    <ArchiveRestore size={13} aria-hidden="true" />
                  ) : (
                    <Archive size={13} aria-hidden="true" />
                  )}
                  <span>{chat.archived ? 'Unarchive' : 'Archive'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar__menu-item sidebar__menu-item--danger"
                  onClick={() => {
                    onDeleteConversation(chat.id);
                    setOpenMenuId(null);
                  }}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>Delete</span>
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </li>
    );
  };

  const sidebarClasses = [
    'sidebar',
    isCollapsedView ? 'sidebar--desktop-collapsed' : '',
    mobileOpen ? 'sidebar--mobile-open' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <div
        className={`sidebar-backdrop${
          mobileOpen ? ' sidebar-backdrop--visible' : ''
        }`}
        aria-hidden="true"
        onClick={onCloseMobile}
      />

      <aside ref={sidebarRef} className={sidebarClasses} aria-label="Chat history sidebar">
        <div className="sidebar__header">
          {!isCollapsedView ? (
            <span className="sidebar__heading">
              <History
                size={15}
                strokeWidth={2}
                className="sidebar__heading-icon"
                aria-hidden="true"
              />
              <span>Chat History</span>
            </span>
          ) : null}

          {isMobileViewport ? (
            <button
              type="button"
              className="sidebar__icon-btn"
              aria-label="Close chat history drawer"
              title="Close sidebar"
              onClick={onCloseMobile}
            >
              <X size={18} strokeWidth={1.9} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="sidebar__icon-btn"
              aria-label={
                isCollapsedView ? 'Expand sidebar' : 'Collapse sidebar'
              }
              aria-expanded={!isCollapsedView}
              title={isCollapsedView ? 'Expand sidebar' : 'Collapse sidebar'}
              onClick={onToggleDesktop}
            >
              {isCollapsedView ? (
                <PanelLeftOpen size={18} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <PanelLeftClose size={18} strokeWidth={1.9} aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        <button
          type="button"
          className="sidebar__new-chat"
          aria-label="Start a new chat"
          title="New chat"
          onClick={() => {
            onNewChat();
            onCloseMobile();
          }}
        >
          <SquarePen
            size={17}
            strokeWidth={2}
            className="sidebar__new-chat-icon"
            aria-hidden="true"
          />
          {!isCollapsedView ? <span>New chat</span> : null}
        </button>

        {!isCollapsedView ? (
          <div className="sidebar__section">
            <div className="sidebar__section-top">
              <span className="sidebar__sample-tag">
                {samplesHidden ? 'Session Chats' : 'Conversations'}
              </span>
              {hasAnySamplesVisible ? (
                <button
                  type="button"
                  className="sidebar__clear-btn"
                  title="Hide sample entries"
                  onClick={onClearSamples}
                >
                  Clear samples
                </button>
              ) : samplesHidden ? (
                <button
                  type="button"
                  className="sidebar__clear-btn"
                  title="Restore sample entries"
                  onClick={onRestoreSamples}
                >
                  Restore samples
                </button>
              ) : null}
            </div>

            {conversations.length > 0 ? (
              <div
                className="sidebar__scroll"
                tabIndex={0}
                role="region"
                aria-label="Conversation history list"
              >
                {pinnedItems.length > 0 ? (
                  <div className="sidebar__group">
                    <span className="sidebar__group-label">Pinned</span>
                    <ul className="sidebar__list">{pinnedItems.map(renderConversationRow)}</ul>
                  </div>
                ) : null}

                {CONVERSATION_GROUPS.map((groupName) => {
                  const groupItems = activeItems.filter((item) => item.group === groupName);
                  if (groupItems.length === 0) {
                    return null;
                  }

                  return (
                    <div key={groupName} className="sidebar__group">
                      <span className="sidebar__group-label">{groupName}</span>
                      <ul className="sidebar__list">{groupItems.map(renderConversationRow)}</ul>
                    </div>
                  );
                })}

                {archivedItems.length > 0 ? (
                  <div className="sidebar__group sidebar__group--archived">
                    <button
                      type="button"
                      className="sidebar__archived-toggle"
                      aria-expanded={showArchived}
                      onClick={() => setShowArchived((prev) => !prev)}
                    >
                      {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>Archived ({archivedItems.length})</span>
                    </button>
                    {showArchived ? (
                      <ul className="sidebar__list">{archivedItems.map(renderConversationRow)}</ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="sidebar__empty" role="status">
                <span className="sidebar__empty-title">No saved conversations</span>
                <p className="sidebar__empty-copy">
                  Ask a question below to start a session conversation, or restore the sample chats.
                </p>
                <button
                  type="button"
                  className="sidebar__restore-btn"
                  onClick={onRestoreSamples}
                >
                  Show sample entries
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="sidebar__collapsed-rail">
            <button
              type="button"
              className="sidebar__icon-btn"
              aria-label="Expand chat history list"
              title="View recent chats"
              onClick={onToggleDesktop}
            >
              <History size={18} strokeWidth={1.9} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="sidebar__footer" title="AU Small Finance Bank">
          <span className="sidebar__status-dot" aria-hidden="true" />
          {!isCollapsedView ? <span>AU Small Finance Bank</span> : null}
        </div>
      </aside>
    </>
  );
}
