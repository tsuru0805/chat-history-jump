import React from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, radius } from '../theme';
import type { ConversationInfo } from '../types';

interface Props {
  visible: boolean;
  conversations: ConversationInfo[];
  current: string | null;
  onClose: () => void;
  onPick: (cid: string) => void;
}

export function ConversationPicker({ visible, conversations, current, onClose, onPick }: Props) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.card} onPress={() => {}} testID="conversation-picker">
          <Text style={styles.title}>Conversations</Text>
          <ScrollView style={styles.list}>
            {conversations.length === 0 && <Text style={styles.empty}>None</Text>}
            {conversations.map((c) => {
              const active = c.conversation_id === current;
              return (
                <Pressable
                  key={c.conversation_id}
                  onPress={() => onPick(c.conversation_id)}
                  style={({ pressed }) => [styles.row, (pressed || active) && styles.rowActive]}
                  testID={`conv-${c.conversation_id}`}
                >
                  <Text style={[styles.cid, active && styles.cidActive]}>{c.conversation_id}</Text>
                  <Text style={styles.count}>{c.count} messages</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 360,
    maxHeight: '70%',
    backgroundColor: colors.surface,
    borderRadius: radius + 4,
    padding: 12,
  },
  title: { fontSize: 15, fontWeight: '600', color: colors.muted, paddingHorizontal: 8, paddingBottom: 6 },
  list: { flexGrow: 0 },
  empty: { color: colors.faint, padding: 12 },
  row: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius - 2,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  rowActive: { backgroundColor: colors.accentSoft },
  cid: { fontSize: 15, color: colors.text },
  cidActive: { color: colors.accent, fontWeight: '600' },
  count: { fontSize: 12, color: colors.muted },
});
