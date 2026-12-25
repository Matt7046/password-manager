import PrivacyPanel from '../../PrivacyPanel';
import { passkeyRequest } from '../../services/api';
import { ScrollView } from 'react-native';
import { Alert as SessionAlert } from 'react-native';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity as RNTouchableOpacity,
  TextInput,
  ActivityIndicator,
  RefreshControl,
  Modal,
  Platform,
  Linking,
} from 'react-native';
import { TouchableOpacity } from 'react-native-gesture-handler';
import { useRouter, useFocusEffect } from 'expo-router';
import { useAuth } from '@/src/contexts/AuthContext';
import { api, PasswordEntry } from '@/src/services/api';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { showAlert, showConfirm } from '@/src/utils/alert';
import DraggableFlatList, {
  RenderItemParams,
  ScaleDecorator,
} from 'react-native-draggable-flatlist';
import WebSortableList, { WebDragHandleProps } from './WebSortableList';
import { styles } from './Home.styles';

const PERSONALITY_URL = 'https://colorsdev.tech/personality';

export default function Home() {
  const [passwords, setPasswords] = useState<PasswordEntry[]>([]);
  const [filteredPasswords, setFilteredPasswords] = useState<PasswordEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string>('Tutti');
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [reorderMode, setReorderMode] = useState(false);
  const [dragging, setDragging] = useState(false);
  const { isAuthenticated, userEmail, logout, isBiometricEnabled, enableBiometric, disableBiometric } = useAuth();
  const router = useRouter();

  const categories = ['Tutti', 'Social Media', 'Email', 'Banca', 'Acquisti', 'Lavoro', 'Intrattenimento', 'Videogiochi', 'Viaggi', 'Istruzione', 'Salute', 'Altro'];
  const listClean = selectedCategory === 'Tutti' && !searchQuery.trim();
  const canReorder = listClean && reorderMode && !reordering;
  const [keyPanel, setKeyPanel] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const keyInFlight = useRef(false);
  const [label, setLabel] = useState('');
  const [devices, setDevices] = useState<{id: string, label: string, created_at?: string}[]>([]);
  useEffect(() => {
    if (!keyPanel) return;
    let active = true;
    passkeyRequest('/list').then(r => { if (active) setDevices(r.items); })
      .catch(() => { if (active) showAlert('Passkey', 'Elenco non disponibile. Riprova.'); });
    return () => { active = false; };
  }, [keyPanel]);
  const closeKeyPanel = () => { setLabel(''); setDevices([]); setConfirmation(''); setKeyPanel(false); };
  const submitPasskey = async (remove: boolean, credential?: string) => {
    if (keyInFlight.current || !confirmation) return;
    keyInFlight.current = true;
    setKeyBusy(true);
    try {
      if (remove) await disableBiometric(confirmation, credential);
      else await enableBiometric(confirmation, label);
      closeKeyPanel();
      showAlert('Password Manager', credential ? 'Passkey revocata. Le altre restano disponibili.' : remove ? 'Passkey revocate. Puoi rimuoverle anche dal gestore del dispositivo.'
        : 'Passkey attiva. Al prossimo accesso scegli Sblocca con biometria o PIN.');
    } catch (error: any) {
      setConfirmation('');
      showAlert('Passkey', error.message);
    } finally { keyInFlight.current = false; setKeyBusy(false); }
  };
  const isWeb = Platform.OS === 'web';

  useFocusEffect(
    useCallback(() => {
      if (isAuthenticated && userEmail) {
        loadPasswords();
      }
    }, [isAuthenticated, userEmail])
  );

  useEffect(() => {
    filterPasswords();
  }, [passwords, searchQuery, selectedCategory]);

  useEffect(() => {
    if (!listClean && reorderMode) {
      setReorderMode(false);
    }
  }, [listClean, reorderMode]);

  const loadPasswords = async () => {
    if (!isAuthenticated || !userEmail) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    try {
      const data = await api.getAllPasswords(userEmail);
      setPasswords(data);
    } catch (error) {
      if (isAuthenticated) {
        showAlert('Errore', 'Impossibile caricare le password');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  const filterPasswords = () => {
    let filtered = passwords;

    if (selectedCategory !== 'Tutti') {
      filtered = filtered.filter(p => p.category === selectedCategory);
    }

    if (searchQuery) {
      filtered = filtered.filter(p =>
        p.account_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        p.username.toLowerCase().includes(searchQuery.toLowerCase())
      );
    }

    setFilteredPasswords(filtered);
  };

  const persistOrder = async (ordered: PasswordEntry[]) => {
    if (!userEmail || !isAuthenticated) return;
    setReordering(true);
    setPasswords(ordered);
    setFilteredPasswords(ordered);
    try {
      await api.reorderPasswords(
        userEmail,
        ordered.map((p) => p.id),
      );
    } catch (error: any) {
      showAlert('Errore', error.message || 'Impossibile salvare l\'ordine');
      await loadPasswords();
    } finally {
      setReordering(false);
    }
  };

  const moveItem = (id: string, direction: -1 | 1) => {
    if (!canReorder) return;
    const idx = filteredPasswords.findIndex((p) => p.id === id);
    const nextIdx = idx + direction;
    if (idx < 0 || nextIdx < 0 || nextIdx >= filteredPasswords.length) return;
    const next = [...filteredPasswords];
    const [item] = next.splice(idx, 1);
    next.splice(nextIdx, 0, item);
    void persistOrder(next);
  };

  const handleCopyPassword = async (password: string, accountName: string) => {
    await Clipboard.setStringAsync(password);
    showAlert('Copiato', `Password di ${accountName} copiata negli appunti`);
  };

  const handleDeletePassword = (id: string, accountName: string) => {
    if (!userEmail || !isAuthenticated) {
      showAlert('Errore', 'Sessione scaduta. Accedi di nuovo.');
      router.replace('/login');
      return;
    }

    showConfirm(
      'Conferma',
      `Vuoi eliminare la password per ${accountName}?`,
      async () => {
        try {
          await api.deletePassword(id, userEmail);
          await loadPasswords();
          showAlert('Successo', 'Password eliminata');
        } catch (error: any) {
          showAlert('Errore', error.message || 'Impossibile eliminare la password');
        }
      },
      'Elimina',
    );
  };

  const handleEnableBiometric = async () => {
    try {
      await enableBiometric();
      showAlert('Successo', 'Autenticazione biometrica abilitata');
    } catch (error: any) {
      showAlert('Errore', error.message);
    }
  };

  const handleDisableBiometric = () => {
    showConfirm(
      'Disabilita Biometrica',
      'Vuoi disabilitare l\'accesso biometrico? Potrai riabilitarlo dopo il prossimo login.',
      async () => {
        try {
          await disableBiometric();
          showAlert('Successo', 'Autenticazione biometrica disabilitata');
        } catch (error: any) {
          showAlert('Errore', error.message);
        }
      },
      'Disabilita',
    );
  };

  const handleToggleBiometric = () => {
    if (isBiometricEnabled) {
      handleDisableBiometric();
    } else {
      showConfirm('Abilitare lo sblocco biometrico?',
        'Il dispositivo protegge una credenziale per 30 giorni. Sostituisce lo sblocco nativo precedente e puoi revocarla anche dal web.',
        handleEnableBiometric, 'Abilita');
    }
  };

  const getCategoryIcon = (category: string) => {
    const icons: { [key: string]: any } = {
      'Social Media': 'share-social',
      'Email': 'mail',
      'Banca': 'cash',
      'Acquisti': 'cart',
      'Lavoro': 'briefcase',
      'Intrattenimento': 'film',
      'Videogiochi': 'game-controller',
      'Viaggi': 'airplane',
      'Istruzione': 'school',
      'Salute': 'fitness',
      'Altro': 'ellipsis-horizontal',
    };
    return icons[category] || 'key';
  };

  const renderCardBody = (
    item: PasswordEntry,
    index: number,
    isActive: boolean,
    drag?: () => void,
    DragHandle?: React.ComponentType<WebDragHandleProps>,
  ) => {
    const HandleWrap = DragHandle;
    const handleIcon = <Ionicons name="menu" size={26} color="#4ecdc4" />;
    const cardMainContent = (
      <>
        <View style={styles.iconCircle}>
          <Ionicons name={getCategoryIcon(item.category)} size={24} color="#4ecdc4" />
        </View>
        <View style={styles.cardInfo}>
          <Text style={styles.accountName}>{item.account_name}</Text>
          <Text style={styles.username}>{item.username}</Text>
          <View style={styles.tagContainer}>
            <Text style={styles.categoryBadge}>{item.category}</Text>
            {item.tags.map((tag, tagIndex) => (
              <Text key={tagIndex} style={styles.tag}>#{tag}</Text>
            ))}
          </View>
        </View>
      </>
    );

    return (
      <View
        style={[
          styles.passwordCard,
          isActive && styles.passwordCardActive,
          canReorder && styles.passwordCardReorder,
        ]}
      >
        <View style={styles.cardHeader}>
          {canReorder ? (
            HandleWrap ? (
              <HandleWrap style={styles.dragHandle}>{handleIcon}</HandleWrap>
            ) : (
              <TouchableOpacity
                style={styles.dragHandle}
                onLongPress={drag}
                delayLongPress={250}
                disabled={isActive}
                accessibilityLabel="Tieni premuto e trascina per riordinare"
              >
                {handleIcon}
              </TouchableOpacity>
            )
          ) : null}

          {canReorder && HandleWrap ? (
            <HandleWrap style={styles.cardMain} captureTouch={false}>
              {cardMainContent}
            </HandleWrap>
          ) : (
            <RNTouchableOpacity
              style={styles.cardMain}
              onPress={() => {
                if (canReorder) return;
                router.push(`/password-detail?id=${item.id}`);
              }}
              onLongPress={canReorder ? drag : undefined}
              delayLongPress={250}
              activeOpacity={0.85}
              disabled={isActive}
            >
              {cardMainContent}
            </RNTouchableOpacity>
          )}
        </View>

        {canReorder ? (
          <View style={styles.reorderActions}>
            <RNTouchableOpacity
              style={[styles.reorderBtn, index === 0 && styles.reorderBtnDisabled]}
              disabled={index === 0 || reordering}
              onPress={() => moveItem(item.id, -1)}
              accessibilityLabel="Sposta su"
            >
              <Ionicons name="chevron-up" size={22} color={index === 0 ? '#444' : '#4ecdc4'} />
            </RNTouchableOpacity>
            <RNTouchableOpacity
              style={[
                styles.reorderBtn,
                index >= filteredPasswords.length - 1 && styles.reorderBtnDisabled,
              ]}
              disabled={index >= filteredPasswords.length - 1 || reordering}
              onPress={() => moveItem(item.id, 1)}
              accessibilityLabel="Sposta giu"
            >
              <Ionicons
                name="chevron-down"
                size={22}
                color={index >= filteredPasswords.length - 1 ? '#444' : '#4ecdc4'}
              />
            </RNTouchableOpacity>
          </View>
        ) : (
          <View style={styles.cardActions}>
            <RNTouchableOpacity
              style={styles.actionButton}
              onPress={() => handleCopyPassword(item.password, item.account_name)}
            >
              <Ionicons name="copy" size={20} color="#4ecdc4" />
            </RNTouchableOpacity>
            <RNTouchableOpacity
              style={styles.actionButton}
              onPress={() => router.push(`/edit-password?id=${item.id}`)}
            >
              <Ionicons name="create" size={20} color="#ffa500" />
            </RNTouchableOpacity>
            <RNTouchableOpacity
              style={styles.actionButton}
              onPress={() => handleDeletePassword(item.id, item.account_name)}
            >
              <Ionicons name="trash" size={20} color="#ff6b6b" />
            </RNTouchableOpacity>
          </View>
        )}
      </View>
    );
  };

  const renderNativeItem = ({ item, drag, isActive, getIndex }: RenderItemParams<PasswordEntry>) => {
    const index = getIndex?.() ?? 0;
    return (
      <ScaleDecorator activeScale={1.03}>
        {renderCardBody(item, index, isActive, drag)}
      </ScaleDecorator>
    );
  };

  const listRefreshControl = reorderMode ? undefined : (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={() => {
        setRefreshing(true);
        loadPasswords();
      }}
      tintColor="#4ecdc4"
    />
  );

  const listEmpty = (
    <View style={styles.emptyContainer}>
      <Ionicons name="lock-open" size={64} color="#666" />
      <Text style={styles.emptyText}>Nessuna password trovata</Text>
      <Text style={styles.emptySubtext}>Aggiungi la tua prima password</Text>
    </View>
  );

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#4ecdc4" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {isWeb && <Modal transparent visible={keyPanel} onRequestClose={closeKeyPanel} animationType="fade">
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: 'rgba(0,0,0,0.65)', padding: 18 }}>
          <ScrollView keyboardShouldPersistTaps="handled" style={{ width: '100%', maxWidth: 420, maxHeight:'96%', backgroundColor:'#16213e', borderRadius:16, flexGrow:0 }} contentContainerStyle={{padding:20,gap:12}}>
            <Text style={{ color: '#fff', fontSize: 21, fontWeight: '700' }}>Sblocco biometrico</Text>
            <Text style={{ color: '#d8e2ef', lineHeight: 21 }}>
              Crea una passkey con impronta, volto o PIN. Il dispositivo verifica la tua identità.
              Conferma con la password master. Potrai continuare a usarla per accedere.
            </Text>
            <TextInput testID="passkey-confirmation" autoComplete="current-password" secureTextEntry
              placeholder="Password master" placeholderTextColor="#aebed4" accessibilityLabel="Conferma password master"
              style={{ backgroundColor: '#0e172c', color: '#fff', padding: 14, borderRadius: 8 }}
              value={confirmation} onChangeText={setConfirmation} editable={!keyBusy} />
            {devices.map((key, idx) =>
              <View key={key.id} style={{flexDirection:'row',gap:6,alignItems:'center'}}>
                <Text style={{flex:1,color:'#d8e2ef'}}>{key.label} · {key.created_at ? new Date(key.created_at + (key.created_at.endsWith('Z') ? '' : 'Z')).toLocaleDateString('it-IT') : 'data non disponibile'}</Text>
                <RNTouchableOpacity disabled={keyBusy || !confirmation} testID={'remove-key-' + idx}
                  onPress={() => showConfirm('Revoca una passkey', 'Revocare solo ' + key.label + '?', () => submitPasskey(true, key.id))}>
                  <Text style={{color:'#ff9e9e',opacity:confirmation ? 1 : 0.6,padding:8}}>Revoca</Text>
                </RNTouchableOpacity>
              </View>)}
            <TextInput value={label} onChangeText={setLabel} maxLength={48} editable={!keyBusy} accessibilityLabel="Nome nuova passkey"
              placeholder="Nome nuova passkey (facoltativo)" placeholderTextColor="#aebed4"
              style={{backgroundColor:'#0e172c',color:'#fff',padding:12,borderRadius:8}}/>
            <RNTouchableOpacity testID="passkey-create" disabled={!confirmation || keyBusy} onPress={() => submitPasskey(false)}
              style={{ backgroundColor: '#4ecdc4', padding: 14, borderRadius: 8, opacity: confirmation && !keyBusy ? 1 : 0.6 }}>
              <Text style={{ textAlign: 'center', color: '#10172e', fontWeight: '700' }}>
                {keyBusy ? 'Attendi…' : 'Crea passkey su questo dispositivo'}
              </Text>
            </RNTouchableOpacity>
            {isBiometricEnabled && <RNTouchableOpacity testID="passkey-revoke" disabled={keyBusy || !confirmation}
              onPress={() => showConfirm('Revoca tutte le passkey', 'Su tutti i dispositivi servirà la password master. Continuare?', () => submitPasskey(true))}>
              <Text style={{ textAlign: 'center', color: '#ff9e9e' }}>Revoca tutte le passkey</Text>
            </RNTouchableOpacity>}
            <RNTouchableOpacity disabled={keyBusy} onPress={closeKeyPanel}>
              <Text style={{ textAlign: 'center', color: '#d8e2ef' }}>Annulla</Text>
            </RNTouchableOpacity>
          </ScrollView>
        </View>
      </Modal>}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Password Manager</Text>
        <View style={styles.headerActions}>
          <RNTouchableOpacity
            style={styles.headerButton}
            onPress={() => Linking.openURL(PERSONALITY_URL)}
            accessibilityLabel="Analisi personalita"
          >
            <Ionicons name="color-wand-outline" size={22} color="#60a5fa" />
          </RNTouchableOpacity>
          {listClean ? (
            <RNTouchableOpacity
              style={styles.headerButton}
              onPress={() => setReorderMode((v) => !v)}
              accessibilityLabel="Modalita riordino"
            >
              <Ionicons
                name={reorderMode ? 'checkmark-circle' : 'swap-vertical'}
                size={24}
                color={reorderMode ? '#4ecdc4' : '#666'}
              />
            </RNTouchableOpacity>
          ) : null}
          <RNTouchableOpacity
            testID="toggle-biometric-button"
            style={styles.headerButton}
            accessibilityRole="button"
            accessibilityLabel="Gestisci sblocco biometrico"
            onPress={() => isWeb ? setKeyPanel(true) : handleToggleBiometric()}
          >
            <Ionicons
              name={isBiometricEnabled ? 'finger-print' : 'finger-print-outline'}
              size={24}
              color={isBiometricEnabled ? '#4ecdc4' : '#666'}
            />
          </RNTouchableOpacity>
          <PrivacyPanel/>
          <RNTouchableOpacity
            testID="logout-button"
            style={styles.headerButton}
            onPress={async () => {
              try { await logout(); } catch {
                SessionAlert.alert('Sessione', 'Disconnessione non riuscita. Riprova quando sei online.');
                return;
              }
              router.replace('/login');
            }}
          >
            <Ionicons name="log-out" size={24} color="#ff6b6b" />
          </RNTouchableOpacity>
        </View>
      </View>

      <View style={styles.searchContainer}>
        <Ionicons name="search" size={20} color="#666" style={styles.searchIcon} />
        <TextInput
          style={styles.searchInput}
          placeholder="Cerca per nome account..."
          placeholderTextColor="#666"
          value={searchQuery}
          onChangeText={setSearchQuery}
          editable={!reorderMode}
        />
        {searchQuery ? (
          <RNTouchableOpacity onPress={() => setSearchQuery('')}>
            <Ionicons name="close-circle" size={20} color="#666" />
          </RNTouchableOpacity>
        ) : null}
      </View>

      <RNTouchableOpacity
        style={[styles.categorySelector, reorderMode && styles.categorySelectorDisabled]}
        onPress={() => {
          if (reorderMode) return;
          setShowCategoryModal(true);
        }}
        disabled={reorderMode}
      >
        <Ionicons name="filter" size={20} color="#4ecdc4" />
        <Text style={styles.categoryText}>{selectedCategory}</Text>
        <Ionicons name="chevron-down" size={20} color="#4ecdc4" />
      </RNTouchableOpacity>

      {reorderMode ? (
        <Text style={styles.reorderHint}>
          Scorri la lista liberamente. Per spostare: tieni premuto ≡ (o la card), oppure usa ↑↓
        </Text>
      ) : null}

      {isWeb ? (
        <WebSortableList
          data={filteredPasswords}
          enabled={canReorder}
          onDraggingChange={setDragging}
          onDragEnd={(data) => {
            if (!canReorder) return;
            void persistOrder(data);
          }}
          keyExtractor={(item) => item.id}
          renderItem={({ item, index, isActive, DragHandle }) =>
            renderCardBody(item, index, isActive, undefined, DragHandle)
          }
          style={{ flex: 1 }}
          contentContainerStyle={styles.listContainer}
          scrollEnabled
          refreshControl={listRefreshControl}
          ListEmptyComponent={listEmpty}
        />
      ) : (
        <DraggableFlatList
          data={filteredPasswords}
          onDragBegin={() => setDragging(true)}
          onDragEnd={({ data }) => {
            setDragging(false);
            if (!canReorder) return;
            void persistOrder(data);
          }}
          keyExtractor={(item) => item.id}
          renderItem={renderNativeItem}
          containerStyle={{ flex: 1 }}
          contentContainerStyle={styles.listContainer}
          activationDistance={canReorder ? 8 : 9999}
          autoscrollSpeed={80}
          autoscrollThreshold={60}
          scrollEnabled={!dragging}
          refreshControl={listRefreshControl}
          ListEmptyComponent={listEmpty}
        />
      )}

      {!reorderMode ? (
        <RNTouchableOpacity
          style={styles.addButton}
          onPress={() => router.push('/add-password')}
        >
          <Ionicons name="add" size={32} color="#1a1a2e" />
        </RNTouchableOpacity>
      ) : null}

      <Modal
        visible={showCategoryModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowCategoryModal(false)}
      >
        <RNTouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setShowCategoryModal(false)}
        >
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Seleziona Categoria</Text>
            {categories.map((cat) => (
              <RNTouchableOpacity
                key={cat}
                style={[
                  styles.categoryOption,
                  selectedCategory === cat && styles.categoryOptionSelected,
                ]}
                onPress={() => {
                  setSelectedCategory(cat);
                  setShowCategoryModal(false);
                }}
              >
                <Text
                  style={[
                    styles.categoryOptionText,
                    selectedCategory === cat && styles.categoryOptionTextSelected,
                  ]}
                >
                  {cat}
                </Text>
                {selectedCategory === cat && (
                  <Ionicons name="checkmark" size={20} color="#4ecdc4" />
                )}
              </RNTouchableOpacity>
            ))}
          </View>
        </RNTouchableOpacity>
      </Modal>
    </View>
  );
}
