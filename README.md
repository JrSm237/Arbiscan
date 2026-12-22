# ArbiScan 2.0

Scanner d'arbitrage crypto **vérifié** + signaux spot + funding futures. Node 22, zéro dépendance, API publiques (aucune clé d'exchange), interface PWA dans le style de DevBot.

## Onglets
- **Arbitrage** : écarts entre 6 exchanges (Binance, OKX, Bitget, Gate, MEXC, HTX), chacun jugé : EXÉCUTABLE / FAIBLE / SUSPECT / PIÈGE / TROP FIN / NON RENTABLE / À VÉRIFIER.
- **Arbitrage > Triangulaire** : cycles USDT → pièce → BTC/ETH → USDT sur un seul exchange (3 ordres, 3 fois les frais), vérifiés par les carnets.
- **Arbitrage > Spot vs Futures** : test papier delta-neutre (spot Binance + short perp OKX, levier x1) sur 7 jours, avec journal, funding, stop et rééquilibrage. Aucun ordre réel n'est envoyé.
- **Arbitrage > Combiné** : chaque opportunité EXÉCUTABLE entre exchanges est jouée une seule fois en papier, avec un short de couverture (exchange choisi selon l'opportunité) pendant le transfert simulé ; le résultat est comparé à celui sans couverture.
- **Marchés** : comparaison d'une pièce sur tous les exchanges, pièces les plus échangées, état des exchanges.
- **Spot** : signaux EMA 12/50 (filtre EMA 200, RSI), stop 2 ATR, objectifs 1R/2R/3R, taille de position selon ton capital et ton risque.
- **Futures** : funding des perpétuels (Binance, Gate, Bitget) : portage spot + short, et écart entre exchanges.
- **Journal** : opportunités exécutables détectées, pièges repérés.
- **Réglages** : tous les filtres, exchanges et frais, alertes Telegram.

## Filtres appliqués
Prix nul, carnet croisé, spread trop large, volume 24 h faible, prix périmé (dernier échange loin du carnet), pièces exclues, tokens à levier et stablecoins ; valeur isolée (un exchange seul à son prix), écart suspect, collision de symboles, écart persistant ; carnet d'ordres réel (glissement, profondeur, taille rentable) ; frais taker de chaque exchange ; frais de retrait ; dépôt/retrait suspendus (Bitget, HTX, Gate) ; prix du carnet différent du ticker.

## Déploiement (Render)
Remplace les fichiers du dépôt par ceux de ce dossier (supprime les anciens fichiers, `package-lock.json` et `node_modules` d'abord). Start : `node src/server.js`. Variables optionnelles : `ARBI_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`. Vérifier : `/health`.

## Limites connues
Les tests utilisent de fausses données (`npm test`). Pas d'exécution automatique d'ordres : ArbiScan analyse, il ne trade pas (le test Spot vs Futures est simulé).
