import sys, random, math
sys.path.insert(0, sys.argv[1])
import trading_bot.candle_store as cs
random.seed(7)
def mk(n, t0=0):
    p=100.0; out=[]
    for i in range(n):
        p=max(0.5,p+random.gauss(0,0.7)); out.append({"time":f"T{t0+i}","close":round(p,2)})
    return out
def same(a,b):
    if isinstance(a,dict):
        return all(same(a[k],b[k]) for k in a) and a.keys()==b.keys()
    if isinstance(a,list): return len(a)==len(b) and all(same(x,y) for x,y in zip(a,b))
    return a==b or (isinstance(a,float) and isinstance(b,float) and math.isnan(a) and math.isnan(b))
checks=0; bad=0
for trial in range(300):
    params=random.choice([(12,26,9),(5,13,4),(3,7,2),(24,52,18)]); rp=random.choice([14,7,2,21])
    n=random.randint(5,700); c=mk(n, trial*10000)
    for step in range(60):
        r=random.random()
        if r<0.6: c[-1]=dict(c[-1], close=round((c[-1]["close"] or 100.0)+random.gauss(0,0.3),2))   # тик формирующейся свечи
        elif r<0.75: c.append({"time":f"N{trial}_{step}","close":round((c[-1]["close"] or 100.0)+random.gauss(0,0.5),2)})  # новая свеча
        elif r<0.85 and len(c)>10: c.pop(0)                                     # сдвиг окна
        elif r<0.92 and len(c)>3: i=random.randrange(len(c)-1); c[i]=dict(c[i], close=round((c[i]["close"] or 100.0)+0.37,2))  # правка истории
        elif r<0.95: c[-1]=dict(c[-1], close=None)                             # пустая цена
        else: c[-1]=dict(c[-1], close=round(abs(random.gauss(100,5)),2))
        for _ in range(2):  # повторный вызов на тех же данных (кеш-попадание)
            try: a=cs.calculate_macd_indicator(c,*params); ea=None
            except Exception as e: a=None; ea=type(e)
            try: b=cs._calculate_macd_indicator_full(c,*params); eb=None
            except Exception as e: b=None; eb=type(e)
            checks+=1
            if ea!=eb or (a is not None and not same(a,b)): bad+=1
            try: a=cs.calculate_rsi_indicator(c,rp); ea=None
            except Exception as e: a=None; ea=type(e)
            try: b=cs._calculate_rsi_indicator_full(c,rp); eb=None
            except Exception as e: b=None; eb=type(e)
            checks+=1
            if ea!=eb or a!=b: bad+=1
        def orig_sma(cc,p):
            if len(cc)<p: return None
            closes=[float(x["close"]) for x in cc]
            return sum(closes[-p:])/p
        try: ob=orig_sma(c,9); 
        except Exception: ob="ERR"
        if ob!="ERR":
            sma_ok = cs.calculate_sma(c,9)==ob
        else: sma_ok=True
        checks+=1; bad+= (not sma_ok)
print(f"проверок {checks}, расхождений {bad}")

# --- Два и более тикера с одинаковым временем свечей в одном процессе (боевой шард) ---
cs._PREFIX_CACHE.clear()
hits = {"n": 0}
orig_get = cs._prefix_cache_get
def counting_get(key, pc):
    r = orig_get(key, pc)
    if r is not None: hits["n"] += 1
    return r
cs._prefix_cache_get = counting_get
tick_series = []
for k in range(50):
    random.seed(1000 + k)
    s = mk(601, 0)          # одинаковые time у всех 50 "тикеров"
    tick_series.append(s)
calls = 0; bad2 = 0
for rnd in range(20):       # 20 тиков по всем тикерам по кругу
    for s in tick_series:
        s[-1] = dict(s[-1], close=round(s[-1]["close"] + random.gauss(0, 0.2), 2))
        a = cs.calculate_macd_indicator(s); b = cs._calculate_macd_indicator_full(s)
        c1 = cs.calculate_rsi_indicator(s); d = cs._calculate_rsi_indicator_full(s)
        calls += 2
        if not same(a, b) or c1 != d: bad2 += 1
cs._prefix_cache_get = orig_get
rate = hits["n"] / calls
print(f"мультитикер: вызовов {calls}, расхождений {bad2}, попаданий в кеш {rate:.0%}")
# --- LRU: размер не превышает лимит ---
for i in range(3000):
    cs._prefix_cache_put(("x", i), (), None)
print(f"размер кеша после 3000 вставок: {len(cs._PREFIX_CACHE)} (лимит {cs._PREFIX_CACHE_MAX})")
assert bad == 0 and bad2 == 0 and rate > 0.9 and len(cs._PREFIX_CACHE) <= cs._PREFIX_CACHE_MAX
print("OK")
