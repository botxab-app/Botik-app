# trading_bot/strategies.py
# Стратегии торговли: типы стратегий, комбайнер сигналов, трекер дивергенции
import json
from collections import Counter
from typing import Dict, Optional, Any, List


try:
    from .elliott_wave import ElliottWaveTracker
except ImportError:
    from elliott_wave import ElliottWaveTracker


# ====================== ТИПЫ СТРАТЕГИЙ ======================
class StrategyType:
    """Типы стратегий для комбинирования"""
    MA_CROSS = 'ma_cross'
    MA_DIVERGENCE = 'ma_divergence'
    MA_DIVERGENCE_V2_PRICE = 'ma_divergence_v2_price'
    MACD = 'macd'
    MACD_HIST = 'macd_hist'
    RSI = 'rsi'
    RSI_DIVERGENCE = 'rsi_divergence'
    RSI_MACD = 'rsi_macd'
    ELLIOTT_WAVE = 'elliott_wave'
    TEMA = 'tema'


# ====================== КОМБАЙНЕР СИГНАЛОВ ======================
class SignalCombiner:
    """
    Комбинирует сигналы от разных стратегий.
    
    Режимы комбинирования:
    - 'any': любой сигнал (достаточно одного)
    - 'all': все сигналы должны совпадать
    - 'majority': большинство сигналов
    - 'weighted': взвешенное голосование
    """
    
    def __init__(self, mode: str = 'any', weights: Optional[Dict[str, float]] = None):
        self.mode = mode
        self.weights = dict(weights) if weights else {}
        
    def add_strategy_weight(self, strategy_name: str, weight: float):
        self.weights[strategy_name] = float(weight)
        
    def set_weights(self, weights: Dict[str, float]):
        self.weights = {k: float(v) for k, v in weights.items()}
    
    def combine(self, signals: Dict[str, Optional[str]], current_position_side: Optional[str] = None) -> Optional[str]:
        if not signals:
            return None
            
        active_signals = {k: v for k, v in signals.items() if v is not None}
        
        if not active_signals:
            return None
            
        if self.mode == 'any':
            unique_signals = set(active_signals.values())
            if 'BUY' in unique_signals and 'SELL' in unique_signals:
                # При конфликте BUY и SELL в режиме ANY:
                # - если открыта текущая позиция, приоритет отдается сигналу её закрытия;
                # - если робот вне рынка (FLAT), результирующее состояние — NONE (None).
                pos_side = str(current_position_side or '').lower()
                if pos_side == 'long':
                    return 'SELL'
                if pos_side == 'short':
                    return 'BUY'
                return None
            return next(iter(active_signals.values()))
            
        elif self.mode == 'all':
            unique_signals = set(active_signals.values())
            if len(unique_signals) == 1:
                return unique_signals.pop()
            return None
            
        elif self.mode == 'majority':
            counts = Counter(active_signals.values())
            if len(counts) == 1:
                return counts.most_common(1)[0][0]
            max_count = max(counts.values())
            if list(counts.values()).count(max_count) == 1:
                return counts.most_common(1)[0][0]
            return None
            
        elif self.mode == 'weighted':
            score = 0
            total_weight = 0
            for strategy, signal in active_signals.items():
                weight = self.weights.get(strategy, 1.0)
                total_weight += weight
                score += weight * (1 if signal == 'BUY' else -1)
            
            if total_weight == 0:
                return None
                
            normalized_score = score / total_weight
            
            if normalized_score > 0.1:
                return 'BUY'
            elif normalized_score < -0.1:
                return 'SELL'
            return None
            
        return None
    
    def get_votes(self, signals: Dict[str, Optional[str]]) -> Dict[str, int]:
        active_signals = [s for s in signals.values() if s is not None]
        return dict(Counter(active_signals))
    
    def get_confidence(self, signals: Dict[str, Optional[str]]) -> float:
        active = [s for s in signals.values() if s is not None]
        if not active:
            return 0.0
            
        if len(set(active)) == 1:
            return 1.0
            
        if self.mode == 'weighted':
            total_weight = sum(self.weights.get(k, 1.0) for k in signals.keys())
            if total_weight == 0:
                return 0.0
                
            buy_weight = sum(self.weights.get(k, 1.0) for k, v in signals.items() if v == 'BUY')
            sell_weight = sum(self.weights.get(k, 1.0) for k, v in signals.items() if v == 'SELL')
            
            return max(buy_weight, sell_weight) / total_weight
            
        else:
            counts = Counter(active)
            max_count = max(counts.values())
            return max_count / len(active)


# ====================== ТРЕКЕР ДИВЕРГЕНЦИИ (ЦЕНА КОТИРОВКИ: ₽ / пт.) ======================
class DivergenceTrackerPrice:
    """
    Отслеживает дивергенцию между быстрой и медленной MA.
    ВХОД ПО АБСОЛЮТНОЙ РАЗНИЦЕ ЦЕН КОТИРОВКИ (₽ для акций, пт. для фьючерсов — не в % и не в рублях ВМ).
    Включает защиту от ложных сигналов в начале движения (требование раскрытия веера за пределы порога)
    и детектирование слома тренда (обратное пересечение MA до раскрытия веера).
    """
    
    def __init__(self, entry_distance: float = 0.01, expansion_buffer_percent: float = 0.5, price_step: float = 0.0):
        self.entry_distance = max(0.000001, float(entry_distance))
        self.expansion_buffer_percent = max(0.0, float(expansion_buffer_percent))
        self.price_step = max(0.0, float(price_step or 0.0))
        # Базовый порог раскрытия веера до получения цен MA (в update() пересчитывается от цены актива)
        self.expansion_threshold = self._compute_expansion_threshold(ref_price=0.0)
        self.fan_expanded = False
        self.last_cross_side = None
        self.max_spread = None
        self.spread_history = []
        self.signal_generated = False
        self.entry_zone_active = False
        self.last_signal = None
        self.last_fast_ma = None
        self.last_slow_ma = None

    def set_price_step(self, price_step: float) -> None:
        self.price_step = max(0.0, float(price_step or 0.0))
        ref_p = 0.0
        if self.last_fast_ma is not None and self.last_slow_ma is not None:
            ref_p = (abs(float(self.last_fast_ma)) + abs(float(self.last_slow_ma))) / 2.0
        self.expansion_threshold = self._compute_expansion_threshold(ref_price=ref_p)

    def _compute_expansion_threshold(self, ref_price: float = 0.0) -> float:
        """
        Порог раскрытия веера: спред обязан превысить entry_distance на значимую величину
        (divergence_percent от цены актива, и не менее 25% от entry_distance и 3 шагов цены),
        чтобы не воспринимать микро-колебания сразу после пересечения MA как раскрытие веера.
        """
        pct_buffer = (
            float(ref_price) * (self.expansion_buffer_percent / 100.0)
            if (self.expansion_buffer_percent > 0.0 and ref_price > 0.0)
            else 0.0
        )
        min_buffer = max(self.price_step * 3.0, self.entry_distance * 0.25)
        return self.entry_distance + max(pct_buffer, min_buffer)
        
    def update(self, fast_ma: float, slow_ma: float) -> Dict[str, Any]:
        if fast_ma is None or slow_ma is None:
            return {
                'signal': None,
                'breakdown_cross': False,
                'breakdown_side': None,
                'phase': 'neutral',
                'distance': None,
                'entry_zone_active': False,
                'signal_generated': False,
                'fan_expanded': self.fan_expanded,
                'expansion_threshold': self.expansion_threshold,
                'spread': 0.0,
                'max_spread': self.max_spread,
                'fast_above': False,
                'entry_threshold': self.entry_distance
            }
        
        ref_price = (abs(float(fast_ma)) + abs(float(slow_ma))) / 2.0
        self.expansion_threshold = self._compute_expansion_threshold(ref_price=ref_price)
        current_spread = abs(fast_ma - slow_ma)
        self.spread_history.append(current_spread)
        fast_above = fast_ma > slow_ma
        
        # 1. Отслеживание пересечений средних (Cross Detection)
        breakdown_cross = False
        breakdown_side = None
        
        if self.last_fast_ma is not None and self.last_slow_ma is not None:
            prev_fast_above = self.last_fast_ma > self.last_slow_ma
            # Произошло новое пересечение
            if not prev_fast_above and fast_above:
                # Быстрая пересекла медленную снизу вверх (Golden Cross)
                if self.last_cross_side == 'below' and not self.fan_expanded:
                    # Слом нисходящего тренда до раскрытия веера
                    breakdown_cross = True
                    breakdown_side = 'BUY'
                self.fan_expanded = False
                self.last_cross_side = 'above'
                self.max_spread = current_spread
                self.signal_generated = False
                self.entry_zone_active = False
                self.last_signal = None
            elif prev_fast_above and not fast_above:
                # Быстрая пересекла медленную сверху вниз (Death Cross)
                if self.last_cross_side == 'above' and not self.fan_expanded:
                    # Слом восходящего тренда до раскрытия веера
                    breakdown_cross = True
                    breakdown_side = 'SELL'
                self.fan_expanded = False
                self.last_cross_side = 'below'
                self.max_spread = current_spread
                self.signal_generated = False
                self.entry_zone_active = False
                self.last_signal = None
        else:
            self.last_cross_side = 'above' if fast_above else 'below'
        
        # 2. Фаза динамики спреда
        if len(self.spread_history) >= 2:
            prev_spread = self.spread_history[-2]
            if current_spread < prev_spread:
                phase = 'converging'
            elif current_spread > prev_spread:
                phase = 'diverging'
            else:
                phase = 'neutral'
        else:
            phase = 'neutral'
        
        # 3. Проверка раскрытия веера (Fan Expansion Buffer)
        if not self.fan_expanded:
            if current_spread >= self.expansion_threshold:
                self.fan_expanded = True
        
        if self.max_spread is None or current_spread > self.max_spread:
            self.max_spread = current_spread
            # Сбрасываем signal_generated ТОЛЬКО если спред действительно вышел за expansion_threshold
            # (новое полноценное раскрытие веера), а не на микро-тиках внутри зоны входа
            if current_spread >= self.expansion_threshold:
                self.signal_generated = False
                self.entry_zone_active = False
                self.last_signal = None
        
        signal = None
        distance_to_cross = current_spread
        
        # 4. Проверка условий конвергенции (только ПОСЛЕ раскрытия веера за пределы порога)
        if self.fan_expanded and distance_to_cross <= self.entry_distance:
            self.entry_zone_active = True
            
            if self.entry_zone_active and not self.signal_generated and phase == 'converging':
                if fast_above:
                    signal = 'SELL'
                    self.signal_generated = True
                    self.last_signal = 'SELL'
                else:
                    signal = 'BUY'
                    self.signal_generated = True
                    self.last_signal = 'BUY'
        else:
            self.entry_zone_active = False
            # Повторно взводим сигнал только если спред снова полноценно раскрылся за expansion_threshold
            if phase == 'diverging' and self.fan_expanded and current_spread >= self.expansion_threshold:
                self.signal_generated = False
        
        self.last_fast_ma = fast_ma
        self.last_slow_ma = slow_ma
        
        return {
            'signal': signal,
            'breakdown_cross': breakdown_cross,
            'breakdown_side': breakdown_side,
            'spread': current_spread,
            'max_spread': self.max_spread,
            'distance': distance_to_cross,
            'phase': phase,
            'fast_above': fast_above,
            'entry_zone_active': self.entry_zone_active,
            'signal_generated': self.signal_generated,
            'fan_expanded': self.fan_expanded,
            'expansion_threshold': self.expansion_threshold,
            'entry_threshold': self.entry_distance,
            'fast_ma': fast_ma,
            'slow_ma': slow_ma
        }
    
    def reset(self):
        self.max_spread = None
        self.spread_history = []
        self.signal_generated = False
        self.entry_zone_active = False
        self.fan_expanded = False
        self.last_cross_side = None
        self.last_signal = None
        self.last_fast_ma = None
        self.last_slow_ma = None
    
    def get_status(self) -> Dict[str, Any]:
        return {
            'max_spread': self.max_spread,
            'signal_generated': self.signal_generated,
            'entry_zone_active': self.entry_zone_active,
            'fan_expanded': self.fan_expanded,
            'expansion_threshold': self.expansion_threshold,
            'last_signal': self.last_signal,
            'entry_distance': self.entry_distance,
            'history_length': len(self.spread_history),
            'last_fast_ma': self.last_fast_ma,
            'last_slow_ma': self.last_slow_ma
        }
    
    def get_distance_to_cross(self, fast_ma: float, slow_ma: float) -> Optional[float]:
        if fast_ma is None or slow_ma is None:
            return None
        return abs(fast_ma - slow_ma)
    
    def is_in_entry_zone(self, fast_ma: float, slow_ma: float) -> bool:
        if fast_ma is None or slow_ma is None:
            return False
            
        distance = self.get_distance_to_cross(fast_ma, slow_ma)
        if distance is None:
            return False
            
        return distance <= self.entry_distance
    
    def get_recommended_entry_distance(self, fast_ma: float, slow_ma: float) -> float:
        if fast_ma is None or slow_ma is None:
            return 0.01
            
        current_spread = abs(fast_ma - slow_ma)
        
        if current_spread < 0.001:
            return current_spread * 0.5
        
        recommended = current_spread * 0.1
        if recommended < 0.000001:
            recommended = 0.000001
            
        return recommended
