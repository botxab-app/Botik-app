# trading_bot/strategies.py
# Стратегии торговли: типы стратегий, комбайнер сигналов, трекер дивергенции
import json
from collections import Counter
from typing import Dict, Optional, Any, List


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
    
    def combine(self, signals: Dict[str, Optional[str]]) -> Optional[str]:
        if not signals:
            return None
            
        active_signals = {k: v for k, v in signals.items() if v is not None}
        
        if not active_signals:
            return None
            
        if self.mode == 'any':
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


# ====================== ТРЕКЕР ДИВЕРГЕНЦИИ (ЦЕНА В РУБЛЯХ) ======================
class DivergenceTrackerPrice:
    """
    Отслеживает дивергенцию между быстрой и медленной MA.
    ВХОД ПО ЦЕНЕ В РУБЛЯХ (не в процентах).
    """
    
    def __init__(self, entry_distance: float = 0.01):
        self.entry_distance = entry_distance
        self.max_spread = None
        self.spread_history = []
        self.signal_generated = False
        self.entry_zone_active = False
        self.last_signal = None
        self.last_fast_ma = None
        self.last_slow_ma = None
        
    def update(self, fast_ma: float, slow_ma: float) -> Dict[str, Any]:
        if fast_ma is None or slow_ma is None:
            return {
                'signal': None,
                'phase': 'neutral',
                'distance': None,
                'entry_zone_active': False,
                'signal_generated': False,
                'spread': 0.0,
                'max_spread': self.max_spread,
                'fast_above': False,
                'entry_threshold': self.entry_distance
            }
        
        self.last_fast_ma = fast_ma
        self.last_slow_ma = slow_ma
        
        current_spread = abs(fast_ma - slow_ma)
        self.spread_history.append(current_spread)
        
        fast_above = fast_ma > slow_ma
        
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
        
        if self.max_spread is None or current_spread > self.max_spread:
            self.max_spread = current_spread
            self.signal_generated = False
            self.entry_zone_active = False
            self.last_signal = None
        
        signal = None
        distance_to_cross = current_spread
        
        if distance_to_cross <= self.entry_distance:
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
            if phase == 'diverging':
                self.entry_zone_active = False
                self.signal_generated = False
        
        return {
            'signal': signal,
            'spread': current_spread,
            'max_spread': self.max_spread,
            'distance': distance_to_cross,
            'phase': phase,
            'fast_above': fast_above,
            'entry_zone_active': self.entry_zone_active,
            'signal_generated': self.signal_generated,
            'entry_threshold': self.entry_distance,
            'fast_ma': fast_ma,
            'slow_ma': slow_ma
        }
    
    def reset(self):
        self.max_spread = None
        self.spread_history = []
        self.signal_generated = False
        self.entry_zone_active = False
        self.last_signal = None
        self.last_fast_ma = None
        self.last_slow_ma = None
    
    def get_status(self) -> Dict[str, Any]:
        return {
            'max_spread': self.max_spread,
            'signal_generated': self.signal_generated,
            'entry_zone_active': self.entry_zone_active,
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
