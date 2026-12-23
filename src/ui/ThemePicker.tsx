import { Check } from 'lucide-react';

export type ThemeId = 'cool' | 'soft' | 'romantic' | 'natural' | 'warm' | 'vintage' | 'popular' | 'futuristic' | 'exclusive' | 'dark';

export interface ThemeOption {
  id: ThemeId;
  name: string;
  subtitle: string;
  mode: 'light' | 'dark';
  swatches: readonly [string, string, string, string, string, string];
}

export const THEMES: readonly ThemeOption[] = [
  { id: 'cool', name: 'Cool · 쿨 스카이', subtitle: '청량하고 깔끔한 아이스 블루 화이트', mode: 'light', swatches: ['#bee9e8', '#62b6cb', '#1b4965', '#cae9ff', '#5fa8d3', '#2176a8'] },
  { id: 'soft', name: 'Soft · 소프트 파스텔', subtitle: '부드러운 크림·민트·라벤더 파스텔', mode: 'light', swatches: ['#e2cfc4', '#faedcb', '#c9e4de', '#c6def1', '#dbcdf0', '#f9c6c9'] },
  { id: 'romantic', name: 'Romantic · 로맨틱 핑크', subtitle: '사랑스러운 블러쉬 핑크와 밀크티', mode: 'light', swatches: ['#f3e7d7', '#f7d7cd', '#f8c7c9', '#e8c0c7', '#c7b9c5', '#e5989b'] },
  { id: 'natural', name: 'Natural · 내추럴 라떼', subtitle: '눈이 편안한 린넨 베이지와 카페라떼', mode: 'light', swatches: ['#dd997e', '#fff1e6', '#e7d8c9', '#a5a58d', '#b7b7a4', '#997b66'] },
  { id: 'warm', name: 'Warm · 웜 샌드', subtitle: '따스한 햇살 크림과 테라코타 앰버', mode: 'light', swatches: ['#797d62', '#9b9b7a', '#f1dca7', '#ffcb69', '#d08c60', '#997b66'] },
  { id: 'vintage', name: 'Vintage · 빈티지 아틀리에', subtitle: '클래식 파치먼트와 버밀리온 포인트', mode: 'light', swatches: ['#eedbba', '#c84b31', '#2d4263', '#191919', '#ecb365', '#04293a'] },
  { id: 'popular', name: 'Popular · 오션 비비드', subtitle: '깊고 선명한 프러시안 블루와 민트·골드', mode: 'dark', swatches: ['#003049', '#0a9396', '#94d2bd', '#ffb703', '#f77f00', '#d62828'] },
  { id: 'futuristic', name: 'Futuristic · 네온 사이버', subtitle: '네온 마젠타·인디고·사이버 시안 다크', mode: 'dark', swatches: ['#f72585', '#7400b8', '#3a0ca3', '#4361ee', '#4cc9f0', '#80ffdb'] },
  { id: 'exclusive', name: 'Exclusive · 미드나잇 벨벳', subtitle: '고급스러운 딥 네이비와 로즈골드', mode: 'dark', swatches: ['#8a716a', '#583f3a', '#13262f', '#4f2430', '#14173a', '#071720'] },
  { id: 'dark', name: 'Dark · 모브 라벤더', subtitle: '침침하지 않은 세련된 플럼·라벤더 다크', mode: 'dark', swatches: ['#3e2c41', '#5c527f', '#3c415c', '#b4a5a5', '#222831', '#151515'] },
];

export function getInitialTheme(): ThemeId {
  try {
    const saved = localStorage.getItem('nai-studio-theme') as ThemeId | null;
    if (saved && THEMES.some(t => t.id === saved)) return saved;
  } catch { /* ignore storage errors */ }
  return 'cool';
}

export function applyThemeToDocument(theme: ThemeId) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('nai-studio-theme', theme); } catch { /* ignore storage errors */ }
}

export function ThemePickerPanel({ current, onSelect }: {
  current: ThemeId;
  onSelect: (theme: ThemeId) => void;
}) {
  const lightThemes = THEMES.filter(t => t.mode === 'light');
  const darkThemes = THEMES.filter(t => t.mode === 'dark');

  const renderCard = (item: ThemeOption) => {
    const active = current === item.id;
    return <button type="button" key={item.id} className={`theme-card ${active ? 'active' : ''}`} onClick={() => onSelect(item.id)}>
      <div className="theme-swatches" aria-hidden="true">
        {item.swatches.map((hex, idx) => <span key={idx} style={{ background: hex }} />)}
      </div>
      <div className="theme-card-info">
        <div className="theme-card-title">
          <strong>{item.name}</strong>
          {active && <span className="theme-check"><Check size={13} />사용 중</span>}
        </div>
        <small>{item.subtitle}</small>
      </div>
    </button>;
  };

  return <div className="settings-content">
    <p className="section-description">클릭하는 즉시 작업실 전체 색상이 실시간으로 바뀌어요.</p>
    <section>
      <h3 className="theme-group-title">화사한 라이트 테마</h3>
      <div className="theme-grid">{lightThemes.map(renderCard)}</div>
    </section>
    <section className="form-section">
      <h3 className="theme-group-title">선명한 다크 테마</h3>
      <div className="theme-grid">{darkThemes.map(renderCard)}</div>
    </section>
  </div>;
}
