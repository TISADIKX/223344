import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { ChatSession, UserAccount } from '../types';

interface HistorySidebarProps {
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  sessions: ChatSession[];
  activeSessionId: string | null;
  onSelectSession: (session: ChatSession) => void;
  onNewChat: () => void;
  onRenameSession: (sessionId: string, newTitle: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenSettings: () => void;
  currentUser?: UserAccount | null;
}

type DrawerView = 'main' | 'all';

export const HistorySidebar: React.FC<HistorySidebarProps> = ({
  isOpen,
  onClose,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onDeleteSession,
  onOpenSettings,
  currentUser,
}) => {
  const [drawerView, setDrawerView] = useState<DrawerView>('main');
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [heldSessionId, setHeldSessionId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setDrawerView('main');
      setEditingSessionId(null);
      setHeldSessionId(null);
      setSearchQuery('');
    }
  }, [isOpen, currentUser?.uid, currentUser?.email]);

  useEffect(() => {
    if (editingSessionId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingSessionId]);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('.held-delete-container')) {
        setHeldSessionId(null);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const sortedSessions = [...sessions].sort((a, b) => {
    const timeA = a.updatedAt || a.createdAt || 0;
    const timeB = b.updatedAt || b.createdAt || 0;
    return timeB - timeA;
  });

  const filteredSessions = sortedSessions.filter((s) =>
    searchQuery.trim()
      ? s.title.toLowerCase().includes(searchQuery.trim().toLowerCase())
      : true
  );

  const recentPreviewSessions = sortedSessions.slice(0, 6);

  const handleSaveRename = (sessionId: string) => {
    if (editingTitle.trim()) {
      onRenameSession(sessionId, editingTitle.trim());
    }
    setEditingSessionId(null);
    setEditingTitle('');
  };

  const handleDelete = (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    onDeleteSession(sessionId);
    setHeldSessionId(null);
  };

  const startHold = (sessionId: string) => {
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      setHeldSessionId(sessionId);
    }, 450);
  };

  const cancelHold = () => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const renderSessionRow = (session: ChatSession) => {
    const isActive = session.id === activeSessionId;
    const isEditing = editingSessionId === session.id;
    const isHeld = heldSessionId === session.id;

    return (
      <div
        key={session.id}
        onMouseDown={() => startHold(session.id)}
        onMouseUp={cancelHold}
        onMouseLeave={cancelHold}
        onTouchStart={() => startHold(session.id)}
        onTouchEnd={cancelHold}
        onTouchCancel={cancelHold}
        onContextMenu={(e) => {
          e.preventDefault();
          setHeldSessionId(session.id);
        }}
        onClick={() => {
          if (!isEditing && !isHeld) {
            onSelectSession(session);
            onClose();
          }
        }}
        className={`group relative rounded-xl px-2.5 py-2.5 -mx-2.5 flex items-center justify-between gap-2 transition-colors duration-150 cursor-pointer ${
          isHeld
            ? 'bg-white/[0.1] text-white'
            : isActive
            ? 'bg-white/[0.07] text-white'
            : 'text-[#eceeef] hover:bg-white/[0.05] hover:text-white'
        }`}
      >
        <div className="flex items-center min-w-0 flex-1">
          {isEditing ? (
            <div
              className="flex items-center gap-1.5 flex-1 min-w-0"
              onClick={(e) => e.stopPropagation()}
            >
              <input
                ref={editInputRef}
                type="text"
                value={editingTitle}
                onChange={(e) => setEditingTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveRename(session.id);
                  if (e.key === 'Escape') setEditingSessionId(null);
                }}
                className="w-full bg-[#1f2024] border border-white/25 text-white text-[14px] px-2.5 py-1 rounded-lg outline-none"
              />
              <button
                type="button"
                onClick={() => handleSaveRename(session.id)}
                className="w-7 h-7 rounded-lg flex items-center justify-center text-emerald-400 hover:bg-emerald-500/10 transition cursor-pointer shrink-0"
                title="Save"
              >
                <span className="material-symbols-outlined text-[16px]">check</span>
              </button>
              <button
                type="button"
                onClick={() => setEditingSessionId(null)}
                className="w-7 h-7 rounded-lg flex items-center justify-center text-gray-400 hover:text-white hover:bg-white/10 transition cursor-pointer shrink-0"
                title="Cancel"
              >
                <span className="material-symbols-outlined text-[16px]">close</span>
              </button>
            </div>
          ) : (
            <p className="text-[15px] font-normal truncate leading-snug">
              {session.title}
            </p>
          )}
        </div>

        <AnimatePresence>
          {!isEditing && isHeld && (
            <motion.div
              initial={{ opacity: 0, scale: 0.92, x: 6 }}
              animate={{ opacity: 1, scale: 1, x: 0 }}
              exit={{ opacity: 0, scale: 0.92, x: 6 }}
              transition={{ duration: 0.14 }}
              className="held-delete-container flex items-center gap-1 shrink-0 z-20"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => {
                  setEditingSessionId(session.id);
                  setEditingTitle(session.title);
                  setHeldSessionId(null);
                }}
                className="h-7 px-2 bg-[#2c2d32] hover:bg-[#383a40] border border-white/10 text-white rounded-lg flex items-center text-[12px] font-medium transition cursor-pointer"
                title="Rename chat"
              >
                Rename
              </button>
              <button
                type="button"
                onClick={(e) => handleDelete(session.id, e)}
                className="h-7 px-2.5 bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/25 text-rose-200 rounded-lg flex items-center gap-1 text-[12px] font-medium transition cursor-pointer"
                title="Delete chat"
              >
                <span className="material-symbols-outlined text-[14px]">delete</span>
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex select-none">
          {/* Scrim overlay showing peek of chat workspace on the right */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/60 backdrop-blur-[2px]"
            aria-hidden="true"
          />

          {/* Full-Height Slide-Over Left Drawer matching screenshot */}
          <motion.aside
            id="history-sidebar"
            aria-label="Navigation menu"
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 h-full w-[84%] max-w-[330px] bg-[#161618] border-r border-white/[0.06] flex flex-col justify-between shadow-2xl"
          >
            {/* Top Brand Header */}
            <div className="px-6 pt-[max(1.35rem,env(safe-area-inset-top))] pb-4 flex items-center justify-between shrink-0">
              {drawerView === 'main' ? (
                <button
                  type="button"
                  onClick={() => {
                    onNewChat();
                    onClose();
                  }}
                  className="font-sans text-[22px] font-semibold tracking-tight text-white leading-none cursor-pointer text-left"
                >
                  BloopX
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setDrawerView('main');
                    setSearchQuery('');
                  }}
                  className="inline-flex items-center gap-2 text-[15px] font-medium text-[#d1d5db] hover:text-white transition cursor-pointer min-h-[36px]"
                >
                  <span className="material-symbols-outlined text-[20px]">arrow_back</span>
                  <span>All chats</span>
                </button>
              )}
            </div>

            {/* Scrollable Body */}
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain touch-pan-y px-6 pb-4 font-sans">
              {drawerView === 'main' && (
                <div>
                  {/* Recents */}
                  <p className="text-[13px] font-normal text-[#8e9299] mb-2">Recents</p>

                  {recentPreviewSessions.length === 0 ? (
                    <div className="py-3 text-[14px] text-[#7e828a]">
                      {currentUser
                        ? 'No recent chats yet.'
                        : 'Sign in via Settings to sync your chats.'}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {recentPreviewSessions.map((session) => renderSessionRow(session))}
                    </div>
                  )}

                  {/* View all > */}
                  <button
                    type="button"
                    onClick={() => setDrawerView('all')}
                    className="w-full py-2.5 mt-1 flex items-center justify-between text-[15px] font-normal text-[#a3a7af] hover:text-white transition cursor-pointer"
                  >
                    <span>View all</span>
                    <span className="material-symbols-outlined text-[19px] text-[#8e9299]">
                      chevron_right
                    </span>
                  </button>
                </div>
              )}

              {drawerView === 'all' && (
                <div className="space-y-3">
                  <div className="flex items-center gap-2 bg-[#202124] border border-white/10 rounded-xl px-3 h-10 focus-within:border-white/25 transition-colors">
                    <span className="material-symbols-outlined text-[18px] text-[#8e9299]">
                      search
                    </span>
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search chats..."
                      className="w-full bg-transparent text-[14px] text-white placeholder-[#8e9299] outline-none"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        className="text-gray-400 hover:text-white flex items-center cursor-pointer"
                        aria-label="Clear search"
                      >
                        <span className="material-symbols-outlined text-[16px]">close</span>
                      </button>
                    )}
                  </div>

                  {filteredSessions.length === 0 ? (
                    <div className="py-8 text-center text-[14px] text-[#8e9299]">
                      {searchQuery.trim()
                        ? 'No matching chats found.'
                        : currentUser
                        ? 'No saved conversations yet.'
                        : 'Sign in to view your saved conversations.'}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {filteredSessions.map((session) => renderSessionRow(session))}
                    </div>
                  )}
                </div>
              )}

            </div>

            {/* Bottom Pinned Action Bar matching screenshot */}
            <div className="px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-3 flex items-center justify-between shrink-0">
              <motion.button
                type="button"
                whileTap={{ scale: 0.92 }}
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
                className="w-11 h-11 rounded-full bg-[#2a2b2f] hover:bg-[#35373c] text-[#eceeef] flex items-center justify-center transition shadow-md cursor-pointer"
                title="Settings & Account"
                aria-label="Settings and Account"
              >
                <span className="material-symbols-outlined text-[21px]">settings</span>
              </motion.button>

              <motion.button
                id="sidebar-new-chat-btn"
                type="button"
                whileTap={{ scale: 0.92 }}
                onClick={() => {
                  onNewChat();
                  onClose();
                }}
                className="w-11 h-11 rounded-full bg-[#eceeef] hover:bg-white text-[#141416] flex items-center justify-center transition shadow-lg cursor-pointer"
                title="New chat"
                aria-label="New chat"
              >
                <span className="material-symbols-outlined text-[21px]">edit_square</span>
              </motion.button>
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
};
