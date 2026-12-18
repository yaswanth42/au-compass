import { useEffect, useState } from 'react';
import { AppShell } from './components/layout/AppShell';
import { AuthModal } from './components/layout/AuthModal';
import { useConversations } from './hooks/useConversations';
import { HomePage } from './pages/HomePage';
import { authService, type UserProfile } from './services/authService';
import type { SupportedLanguage } from './types/conversation';

export function App() {
  const [selectedLanguage, setSelectedLanguage] = useState<SupportedLanguage>('EN');
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);

  useEffect(() => {
    let active = true;
    void authService.getCurrentUser().then((user) => {
      if (active) {
        setCurrentUser(user);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const {
    conversations,
    activeConversation,
    activeConversationId,
    samplesHidden,
    isGenerating,
    submitQuestion,
    retryMessage,
    setMessageFeedback,
    selectConversation,
    startNewChat,
    clearSamples,
    restoreSamples,
    renameConversation,
    togglePinConversation,
    toggleArchiveConversation,
    deleteConversation,
  } = useConversations(selectedLanguage);

  return (
    <>
      <AppShell
        conversations={conversations}
        activeConversationId={activeConversationId}
        samplesHidden={samplesHidden}
        selectedLanguage={selectedLanguage}
        onSelectLanguage={setSelectedLanguage}
        onSelectConversation={selectConversation}
        onNewChat={startNewChat}
        onClearSamples={clearSamples}
        onRestoreSamples={restoreSamples}
        onRenameConversation={renameConversation}
        onTogglePinConversation={togglePinConversation}
        onToggleArchiveConversation={toggleArchiveConversation}
        onDeleteConversation={deleteConversation}
        currentUser={currentUser}
        onOpenProfile={() => setAuthModalOpen(true)}
      >
        <HomePage
          activeConversation={activeConversation}
          isGenerating={isGenerating}
          selectedLanguage={selectedLanguage}
          onSubmitQuery={submitQuestion}
          onRetryMessage={retryMessage}
          onFeedback={setMessageFeedback}
        />
      </AppShell>

      <AuthModal
        open={authModalOpen}
        user={currentUser}
        onClose={() => setAuthModalOpen(false)}
        onAuthChange={setCurrentUser}
      />
    </>
  );
}

export default App;
