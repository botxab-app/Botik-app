diff -ruN x/Botik-app-main-full/trading_bot/candle_subscriber.py fix/trading_bot/candle_subscriber.py
--- a/trading_bot/candle_subscriber.py	2026-12-28 20:09:25.000000000 +0400
+++ b/trading_bot/candle_subscriber.py	2026-12-28 21:09:22.640677966 +0400
@@ -276,7 +276,9 @@
                         i for i in instruments
                         if str(i.get('classCode') or '').strip().upper() in ('SPBFUT', 'RFUD', 'SPBF', 'FUT', 'FORTS')
                     ]
-                    quotes_insts = fut_insts if fut_insts else (instruments if self.on_quotes_update else [])
+                    # Quotes (dataType=3) нужны только для ГО фьючерсов (buyDepo/sellDepo); для акций это лишний
+                    # поток событий на каждое изменение котировки. Так же устроен общий хаб (bcs_hub._is_futures_cc).
+                    quotes_insts = fut_insts if self.on_quotes_update else []
                     if quotes_insts:
                         sub_quotes = {
                             'subscribeType': 0,
@@ -474,7 +476,8 @@
                     i for i in instruments
                     if str(i.get('classCode') or '').strip().upper() in ('SPBFUT', 'RFUD', 'SPBF', 'FUT', 'FORTS')
                 ]
-                quotes_insts = fut_insts if fut_insts else (instruments if self.on_quotes_update else [])
+                # Quotes только для фьючерсов — см. комментарий выше
+                quotes_insts = fut_insts if self.on_quotes_update else []
                 if quotes_insts:
                     sub_q = {'subscribeType': 0, 'dataType': 3, 'instruments': quotes_insts}
                     ws.send(json.dumps(sub_q))
diff -ruN x/Botik-app-main-full/trading_bot/ma_bot.py fix/trading_bot/ma_bot.py
--- a/trading_bot/ma_bot.py	2026-12-28 20:09:25.000000000 +0400
+++ b/trading_bot/ma_bot.py	2026-12-28 21:09:07.820527445 +0400
@@ -3194,15 +3194,25 @@
                 callback=self._on_candle_received
             )
 
+        # Минимальный интервал между итерациями, разбуженными стаканом. Стакан ликвидного тикера обновляется
+        # много раз в секунду, и без ограничения каждый робот с активной заявкой выполнял полный run_tick
+        # на каждое обновление. Перестановка заявки и так ограничена разом в 1 с (_ORDERBOOK_CHASE_MIN_INTERVAL_SEC),
+        # поэтому 0,25 с не замедляет реакцию на перебитие, но снимает лишнюю нагрузку на CPU шарда.
+        min_wake_interval = float(getattr(self, '_ORDERBOOK_WAKE_MIN_INTERVAL_SEC', 0.25) or 0.25)
         while self.is_active:
             try:
                 wake_ev = getattr(self, '_orderbook_wake_event', None)
                 if wake_ev is not None:
                     wake_ev.clear()
+                tick_started = time_module.monotonic()
                 sleep_sec = self.run_tick()
                 wait_s = float(sleep_sec) if isinstance(sleep_sec, (int, float)) else 5.0
                 if wake_ev is not None and self.has_pending_orders():
-                    wake_ev.wait(timeout=max(0.05, wait_s))
+                    woke = wake_ev.wait(timeout=max(0.05, wait_s))
+                    if woke:
+                        rest = min_wake_interval - (time_module.monotonic() - tick_started)
+                        if rest > 0:
+                            time_module.sleep(rest)
                 else:
                     time_module.sleep(max(0.05, wait_s))
             except KeyboardInterrupt:
