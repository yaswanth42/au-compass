import { useState, type ReactNode } from 'react';
import type { UserProfile } from '../../services/authService';
import type { Conversation, SupportedLanguage } from '../../types/conversation';
import { Navbar } from './Navbar';
import { Sidebar } from './Sidebar';

export interface AppShellProps {
  conversations: Conversation[];
  activeConversationId: string | null;
  samplesHidden: boolean;
  selectedLanguage: SupportedLanguage;
  onSelectLanguage: (lang: SupportedLanguage) => void;
  onSelectConversation: (conversationId: string) => void;
  onNewChat: () => void;
  onClearSamples: () => void;
  onRestoreSamples: () => void;
  onRenameConversation: (conversationId: string, nextTitle: string) => void;
  onTogglePinConversation: (conversationId: string) => void;
  onToggleArchiveConversation: (conversationId: string) => void;
  onDeleteConversation: (conversationId: string) => void;
  currentUser: UserProfile | null;
  onOpenProfile: () => void;
  children: ReactNode;
}

export function AppShell({
  conversations,
  activeConversationId,
  samplesHidden,
  selectedLanguage,
  onSelectLanguage,
  onSelectConversation,
  onNewChat,
  onClearSamples,
  onRestoreSamples,
  onRenameConversation,
  onTogglePinConversation,
  onToggleArchiveConversation,
  onDeleteConversation,
  currentUser,
  onOpenProfile,
  children,
}: AppShellProps) {
  const [desktopCollapsed, setDesktopCollapsed] = useState<boolean>(false);
  const [mobileOpen, setMobileOpen] = useState<boolean>(false);

  return (
    <div className="app-shell">
      <Sidebar
        conversations={conversations}
        activeConversationId={activeConversationId}
        samplesHidden={samplesHidden}
        desktopCollapsed={desktopCollapsed}
        mobileOpen={mobileOpen}
        onToggleDesktop={() => setDesktopCollapsed((prev) => !prev)}
        onCloseMobile={() => setMobileOpen(false)}
        onSelectConversation={onSelectConversation}
        onNewChat={onNewChat}
        onClearSamples={onClearSamples}
        onRestoreSamples={onRestoreSamples}
        onRenameConversation={onRenameConversation}
        onTogglePinConversation={onTogglePinConversation}
        onToggleArchiveConversation={onToggleArchiveConversation}
        onDeleteConversation={onDeleteConversation}
      />

      <div className="app-shell__workspace">
        <div className="app-shell__inner">
          <div className="app-shell__top">
            <Navbar
              selectedLanguage={selectedLanguage}
              onSelectLanguage={onSelectLanguage}
              onOpenMobileSidebar={() => setMobileOpen(true)}
              currentUser={currentUser}
              onOpenProfile={onOpenProfile}
            />
          </div>

          <main className="app-shell__main" aria-label="AU Compass workspace">
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
