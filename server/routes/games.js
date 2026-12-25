'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { VIP_TIERS } = require('../config');
const { db, withTransaction, logAudit, recordLedgerEntry } = require('../db');
const {
    generateServerSeed,
    provablyFairFloats,
    computeCrashPoint,
    computeMinesBoard
} = require('../crypto-utils');
const { getClientIp, requireAuth, requireNotSelfExcluded } = require('../middleware');
const { serializeUser } = require('./auth');

const router = express.Router();

const MIN_BET_CENTS = 100;       // €1.00
const MAX_BET_CENTS = 100000;    // €1,000.00

// Curva exponencial determinística do Space Crash partilhada entre servidor e cliente
function crashMultiplierAtMs(elapsedMs) {
    if (elapsedMs <= 0) return 1.00;
    const raw = Math.pow(Math.E, 0.00011 * elapsedMs);
    return Math.min(1000.00, Math.floor(raw * 100) / 100);
}

function parseBetCents(amountEur) {
    const num = Number(amountEur);
    if (!Number.isFinite(num) || num <= 0) return null;
    const cents = Math.round(num * 100);
    if (cents < MIN_BET_CENTS || cents > MAX_BET_CENTS) return null;
    return cents;
}

function validateWalletChoice(req, walletRaw) {
    const wallet = walletRaw === 'demo' ? 'demo' : 'real';
    if (wallet === 'real' && !req.user.email_verified) {
        const err = new Error('Verifique o seu email antes de apostar com saldo real (ou alterne para Modo Demo).');
        err.status = 403;
        err.code = 'EMAIL_NOT_VERIFIED';
        throw err;
    }
    return wallet;
}

function debitBetTx({ userId, wallet, game, betCents, description }) {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const balCol = wallet === 'demo' ? 'demo_balance_cents' : 'balance_cents';
    const currentBal = user[balCol];

    if (currentBal < betCents) {
        const err = new Error(wallet === 'demo' ? 'Saldo Demo insuficiente! Recarregue a carteira Demo.' : 'Saldo real insuficiente para esta aposta.');
        err.status = 400;
        err.code = 'INSUFFICIENT_FUNDS';
        throw err;
    }

    const newBal = currentBal - betCents;
    const nonce = user.pf_nonce + 1;
    const nowIso = new Date().toISOString();

    if (wallet === 'real') {
        const newWagering = Math.max(0, user.wagering_remaining_cents - betCents);
        const newBonusLocked = newWagering === 0 ? 0 : user.bonus_locked_cents;
        db.prepare(`
            UPDATE users
            SET balance_cents = ?,
                total_wagered_cents = total_wagered_cents + ?,
                wagering_remaining_cents = ?,
                bonus_locked_cents = ?,
                pf_nonce = ?,
                updated_at = ?
            WHERE id = ?
        `).run(newBal, betCents, newWagering, newBonusLocked, nonce, nowIso, userId);
    } else {
        db.prepare(`
            UPDATE users
            SET demo_balance_cents = ?,
                pf_nonce = ?,
                updated_at = ?
            WHERE id = ?
        `).run(newBal, nonce, nowIso, userId);
    }

    recordLedgerEntry({
        userId,
        wallet,
        type: 'bet',
        amountCents: -betCents,
        balanceAfterCents: newBal,
        description
    });

    return {
        serverSeed: user.pf_server_seed,
        serverSeedHash: user.pf_server_seed_hash,
        clientSeed: user.pf_client_seed,
        nonce,
        balanceAfterCents: newBal,
        vipTier: user.vip_tier
    };
}

function creditWinTx({ userId, wallet, payoutCents, description }) {
    if (payoutCents <= 0) return;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const balCol = wallet === 'demo' ? 'demo_balance_cents' : 'balance_cents';
    const newBal = user[balCol] + payoutCents;
    const nowIso = new Date().toISOString();

    if (wallet === 'real') {
        db.prepare(`
            UPDATE users
            SET balance_cents = ?,
                total_won_cents = total_won_cents + ?,
                updated_at = ?
            WHERE id = ?
        `).run(newBal, payoutCents, nowIso, userId);
    } else {
        db.prepare('UPDATE users SET demo_balance_cents = ?, updated_at = ? WHERE id = ?').run(
            newBal,
            nowIso,
            userId
        );
    }

    recordLedgerEntry({
        userId,
        wallet,
        type: 'payout',
        amountCents: payoutCents,
        balanceAfterCents: newBal,
        description
    });
}

function accrueLossCashbackTx(userId, wallet, lostBetCents) {
    if (wallet !== 'real' || lostBetCents <= 0) return;
    const user = db.prepare('SELECT vip_tier FROM users WHERE id = ?').get(userId);
    const tier = VIP_TIERS[user?.vip_tier] || VIP_TIERS.BRONZE;
    const cashbackCents = Math.floor(lostBetCents * tier.cashbackRate);
    if (cashbackCents > 0) {
        db.prepare('UPDATE users SET cashback_available_cents = cashback_available_cents + ? WHERE id = ?').run(
            cashbackCents,
            userId
        );
    }
}

// ============================================================================
// 1. SPACE CRASH (100% SERVER-AUTHORITATIVE — SEM FUGA DO CRASH POINT)
// ============================================================================
function settleExpiredCrashIfNeeded(round) {
    const state = JSON.parse(round.state_json);
    const elapsedMs = Date.now() - state.startedAtMs;
    const currentMult = crashMultiplierAtMs(elapsedMs);
    if (currentMult >= state.crashPoint) {
        const nowIso = new Date().toISOString();
        withTransaction(() => {
            const fresh = db.prepare('SELECT status FROM game_rounds WHERE id = ?').get(round.id);
            if (fresh.status !== 'active') return;
            db.prepare(`
                UPDATE game_rounds
                SET status = 'lost', payout_cents = 0, multiplier_x100 = ?, settled_at = ?
                WHERE id = ?
            `).run(Math.round(state.crashPoint * 100), nowIso, round.id);
            accrueLossCashbackTx(round.user_id, round.wallet, round.bet_cents);
        });
        return { crashed: true, crashPoint: state.crashPoint, currentMult: state.crashPoint };
    }
    return { crashed: false, currentMult, startedAtMs: state.startedAtMs };
}

router.get('/crash/active', requireAuth, (req, res) => {
    const active = db.prepare(`
        SELECT * FROM game_rounds
        WHERE user_id = ? AND game = 'crash' AND status = 'active'
        ORDER BY id DESC LIMIT 1
    `).get(req.user.id);

    const recentHistory = db.prepare(`
        SELECT round_uid, status, multiplier_x100, bet_cents, payout_cents, wallet
        FROM game_rounds
        WHERE user_id = ? AND game = 'crash' AND status != 'active'
        ORDER BY id DESC LIMIT 8
    `).all(req.user.id);

    if (!active) {
        return res.json({ activeRound: null, recentHistory });
    }

    const check = settleExpiredCrashIfNeeded(active);
    if (check.crashed) {
        const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
        return res.json({
            activeRound: null,
            justCrashed: { roundUid: active.round_uid, crashPoint: check.crashPoint },
            recentHistory,
            user: serializeUser(freshUser, req.sessionRecord.csrfToken)
        });
    }

    return res.json({
        activeRound: {
            roundUid: active.round_uid,
            wallet: active.wallet,
            betEur: (active.bet_cents / 100).toFixed(2),
            startedAtMs: check.startedAtMs,
            serverNowMs: Date.now(),
            currentMultiplier: check.currentMult
        },
        recentHistory
    });
});

router.post('/crash/start', requireAuth, requireNotSelfExcluded, (req, res) => {
    try {
        const wallet = validateWalletChoice(req, req.body?.wallet);
        const betCents = parseBetCents(req.body?.betEur);
        if (!betCents) {
            return res.status(400).json({ error: 'Valor de aposta inválido (mínimo €1.00, máximo €1.000.00).' });
        }

        // Verificar se existe ronda ativa anterior
        const existing = db.prepare(`
            SELECT * FROM game_rounds
            WHERE user_id = ? AND game = 'crash' AND status = 'active'
            ORDER BY id DESC LIMIT 1
        `).get(req.user.id);

        if (existing) {
            const check = settleExpiredCrashIfNeeded(existing);
            if (!check.crashed) {
                return res.status(409).json({
                    error: 'Já possui um voo Space Crash em curso! Retire os ganhos ou aguarde o fim da ronda.'
                });
            }
        }

        const result = withTransaction(() => {
            const pf = debitBetTx({
                userId: req.user.id,
                wallet,
                game: 'crash',
                betCents,
                description: `Aposta Space Crash (€${(betCents / 100).toFixed(2)})`
            });

            const crashPoint = computeCrashPoint(pf.serverSeed, pf.clientSeed, pf.nonce);
            const roundUid = 'cr_' + crypto.randomUUID().replace(/-/g, '');
            const startedAtMs = Date.now();
            const nowIso = new Date(startedAtMs).toISOString();

            const instantCrash = crashPoint <= 1.00;
            const status = instantCrash ? 'lost' : 'active';

            db.prepare(`
                INSERT INTO game_rounds (
                    round_uid, user_id, wallet, game, bet_cents, payout_cents, multiplier_x100,
                    status, state_json, server_seed, server_seed_hash, client_seed, nonce, created_at, settled_at
                ) VALUES (?, ?, ?, 'crash', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                roundUid,
                req.user.id,
                wallet,
                betCents,
                instantCrash ? 100 : 100,
                status,
                JSON.stringify({ crashPoint, startedAtMs }),
                pf.serverSeed,
                pf.serverSeedHash,
                pf.clientSeed,
                pf.nonce,
                nowIso,
                instantCrash ? nowIso : null
            );

            if (instantCrash) {
                accrueLossCashbackTx(req.user.id, wallet, betCents);
            }

            const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            return { roundUid, instantCrash, crashPoint, startedAtMs, pf, user: freshUser };
        });

        if (result.instantCrash) {
            return res.json({
                roundUid: result.roundUid,
                status: 'crashed',
                crashPoint: 1.00,
                provablyFair: {
                    serverSeedHash: result.pf.serverSeedHash,
                    clientSeed: result.pf.clientSeed,
                    nonce: result.pf.nonce
                },
                user: serializeUser(result.user, req.sessionRecord.csrfToken)
            });
        }

        // NOTA DE SEGURANÇA: crashPoint NUNCA é enviado enquanto status === 'active'
        return res.json({
            roundUid: result.roundUid,
            status: 'active',
            startedAtMs: result.startedAtMs,
            serverNowMs: Date.now(),
            provablyFair: {
                serverSeedHash: result.pf.serverSeedHash,
                clientSeed: result.pf.clientSeed,
                nonce: result.pf.nonce
            },
            user: serializeUser(result.user, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error('[CRASH START ERROR]', err);
        return res.status(500).json({ error: 'Erro ao iniciar Space Crash.' });
    }
});

router.get('/crash/tick', requireAuth, (req, res) => {
    const roundUid = String(req.query?.roundUid || '').trim();
    const round = db.prepare('SELECT * FROM game_rounds WHERE round_uid = ? AND user_id = ?').get(roundUid, req.user.id);
    if (!round) {
        return res.status(404).json({ error: 'Ronda não encontrada.' });
    }
    const state = JSON.parse(round.state_json);
    if (round.status !== 'active') {
        return res.json({
            status: round.status === 'lost' ? 'crashed' : round.status,
            crashPoint: state.crashPoint
        });
    }

    const check = settleExpiredCrashIfNeeded(round);
    if (check.crashed) {
        const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
        return res.json({
            status: 'crashed',
            crashPoint: check.crashPoint,
            user: serializeUser(freshUser, req.sessionRecord.csrfToken)
        });
    }

    return res.json({
        status: 'active',
        currentMultiplier: check.currentMult,
        serverNowMs: Date.now()
    });
});

router.post('/crash/cashout', requireAuth, (req, res) => {
    const roundUid = String(req.body?.roundUid || '').trim();
    const round = db.prepare('SELECT * FROM game_rounds WHERE round_uid = ? AND user_id = ?').get(roundUid, req.user.id);
    if (!round || round.game !== 'crash') {
        return res.status(404).json({ error: 'Ronda Space Crash não encontrada.' });
    }
    if (round.status !== 'active') {
        return res.status(400).json({ error: 'Esta ronda já foi encerrada.' });
    }

    const state = JSON.parse(round.state_json);
    const nowMs = Date.now();
    const elapsedMs = nowMs - state.startedAtMs;
    const serverMult = crashMultiplierAtMs(elapsedMs);
    const nowIso = new Date(nowMs).toISOString();

    if (serverMult >= state.crashPoint) {
        const freshUser = withTransaction(() => {
            db.prepare(`
                UPDATE game_rounds
                SET status = 'lost', payout_cents = 0, multiplier_x100 = ?, settled_at = ?
                WHERE id = ? AND status = 'active'
            `).run(Math.round(state.crashPoint * 100), nowIso, round.id);
            accrueLossCashbackTx(round.user_id, round.wallet, round.bet_cents);
            return db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
        });

        return res.json({
            status: 'crashed',
            crashPoint: state.crashPoint,
            message: `BOOM! O foguetão explodiu a ${state.crashPoint.toFixed(2)}x antes da retirada.`,
            user: serializeUser(freshUser, req.sessionRecord.csrfToken)
        });
    }

    const cashoutMult = Math.max(1.01, serverMult);
    const payoutCents = Math.floor(round.bet_cents * cashoutMult);

    const freshUser = withTransaction(() => {
        const updated = db.prepare(`
            UPDATE game_rounds
            SET status = 'cashed_out', payout_cents = ?, multiplier_x100 = ?, settled_at = ?
            WHERE id = ? AND status = 'active'
        `).run(payoutCents, Math.round(cashoutMult * 100), nowIso, round.id);

        if (updated.changes === 0) {
            throw new Error('Ronda já processada concorrentemente.');
        }

        creditWinTx({
            userId: req.user.id,
            wallet: round.wallet,
            payoutCents,
            description: `Prémio Space Crash @ ${cashoutMult.toFixed(2)}x`
        });

        return db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    });

    return res.json({
        status: 'cashed_out',
        cashoutMultiplier: cashoutMult,
        crashPoint: state.crashPoint,
        payoutCents,
        payoutEur: (payoutCents / 100).toFixed(2),
        user: serializeUser(freshUser, req.sessionRecord.csrfToken)
    });
});

// ============================================================================
// 2. MINAS TERRESTRES (TABULEIRO SECRETO NO SERVIDOR ATÉ FIM DE JOGO)
// ============================================================================
function computeMinesMultiplier(totalTiles, minesCount, revealedCount) {
    if (revealedCount <= 0) return 1.00;
    let probInverse = 1.0;
    for (let i = 0; i < revealedCount; i++) {
        probInverse *= (totalTiles - i) / (totalTiles - minesCount - i);
    }
    return Math.max(1.01, Math.floor(probInverse * 0.99 * 100) / 100);
}

router.get('/mines/active', requireAuth, (req, res) => {
    const active = db.prepare(`
        SELECT * FROM game_rounds
        WHERE user_id = ? AND game = 'mines' AND status = 'active'
        ORDER BY id DESC LIMIT 1
    `).get(req.user.id);

    if (!active) {
        return res.json({ activeRound: null });
    }
    const state = JSON.parse(active.state_json);
    const mult = computeMinesMultiplier(state.totalTiles, state.minesCount, state.revealed.length);
    const nextMult = state.revealed.length < state.totalTiles - state.minesCount
        ? computeMinesMultiplier(state.totalTiles, state.minesCount, state.revealed.length + 1)
        : mult;

    return res.json({
        activeRound: {
            roundUid: active.round_uid,
            wallet: active.wallet,
            betCents: active.bet_cents,
            betEur: (active.bet_cents / 100).toFixed(2),
            gridSize: state.gridSize,
            totalTiles: state.totalTiles,
            minesCount: state.minesCount,
            revealed: state.revealed,
            currentMultiplier: mult,
            currentPayoutEur: (Math.floor(active.bet_cents * mult) / 100).toFixed(2),
            nextPayoutEur: (Math.floor(active.bet_cents * nextMult) / 100).toFixed(2)
        }
    });
});

router.post('/mines/start', requireAuth, requireNotSelfExcluded, (req, res) => {
    try {
        const wallet = validateWalletChoice(req, req.body?.wallet);
        const betCents = parseBetCents(req.body?.betEur);
        if (!betCents) {
            return res.status(400).json({ error: 'Valor de aposta inválido (mínimo €1.00, máximo €1.000.00).' });
        }

        const gridSize = parseInt(req.body?.gridSize, 10);
        if (![3, 5, 7].includes(gridSize)) {
            return res.status(400).json({ error: 'Tamanho de grelha inválido (permitido: 3x3, 5x5 ou 7x7).' });
        }
        const totalTiles = gridSize * gridSize;
        const minesCount = parseInt(req.body?.minesCount, 10);
        if (!Number.isInteger(minesCount) || minesCount < 1 || minesCount >= totalTiles) {
            return res.status(400).json({ error: `Número de minas inválido (1 a ${totalTiles - 1}).` });
        }

        const existing = db.prepare(`
            SELECT round_uid FROM game_rounds
            WHERE user_id = ? AND game = 'mines' AND status = 'active'
        `).get(req.user.id);
        if (existing) {
            return res.status(409).json({ error: 'Já tem um jogo de Minas ativo. Termine ou levante o jogo atual.' });
        }

        const result = withTransaction(() => {
            const pf = debitBetTx({
                userId: req.user.id,
                wallet,
                game: 'mines',
                betCents,
                description: `Aposta Minas Terrestres ${gridSize}x${gridSize} (${minesCount} minas)`
            });

            const board = computeMinesBoard(pf.serverSeed, pf.clientSeed, pf.nonce, totalTiles, minesCount);
            const roundUid = 'mn_' + crypto.randomUUID().replace(/-/g, '');
            const nowIso = new Date().toISOString();

            const state = {
                gridSize,
                totalTiles,
                minesCount,
                board,
                revealed: []
            };

            db.prepare(`
                INSERT INTO game_rounds (
                    round_uid, user_id, wallet, game, bet_cents, payout_cents, multiplier_x100,
                    status, state_json, server_seed, server_seed_hash, client_seed, nonce, created_at
                ) VALUES (?, ?, ?, 'mines', ?, 0, 100, 'active', ?, ?, ?, ?, ?, ?)
            `).run(
                roundUid,
                req.user.id,
                wallet,
                betCents,
                JSON.stringify(state),
                pf.serverSeed,
                pf.serverSeedHash,
                pf.clientSeed,
                pf.nonce,
                nowIso
            );

            const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            return { roundUid, pf, user: freshUser };
        });

        const firstStepMult = computeMinesMultiplier(totalTiles, minesCount, 1);

        // NOTA DE SEGURANÇA: state.board NUNCA é enviado ao cliente durante o jogo!
        return res.json({
            roundUid: result.roundUid,
            status: 'active',
            gridSize,
            totalTiles,
            minesCount,
            currentMultiplier: 1.00,
            nextMultiplier: firstStepMult,
            nextPayoutEur: (Math.floor(betCents * firstStepMult) / 100).toFixed(2),
            provablyFair: {
                serverSeedHash: result.pf.serverSeedHash,
                clientSeed: result.pf.clientSeed,
                nonce: result.pf.nonce
            },
            user: serializeUser(result.user, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error('[MINES START ERROR]', err);
        return res.status(500).json({ error: 'Erro ao iniciar Minas Terrestres.' });
    }
});

router.post('/mines/reveal', requireAuth, (req, res) => {
    const roundUid = String(req.body?.roundUid || '').trim();
    const tileIndex = parseInt(req.body?.tileIndex, 10);

    const round = db.prepare('SELECT * FROM game_rounds WHERE round_uid = ? AND user_id = ?').get(roundUid, req.user.id);
    if (!round || round.game !== 'mines' || round.status !== 'active') {
        return res.status(400).json({ error: 'Nenhuma partida ativa encontrada para esta ação.' });
    }

    const state = JSON.parse(round.state_json);
    if (!Number.isInteger(tileIndex) || tileIndex < 0 || tileIndex >= state.totalTiles) {
        return res.status(400).json({ error: 'Posição de célula inválida.' });
    }
    if (state.revealed.includes(tileIndex)) {
        return res.status(400).json({ error: 'Esta célula já foi revelada.' });
    }

    const nowIso = new Date().toISOString();

    // Caso 1: Explosão de mina!
    if (state.board[tileIndex] === 1) {
        const freshUser = withTransaction(() => {
            db.prepare(`
                UPDATE game_rounds
                SET status = 'lost', payout_cents = 0, multiplier_x100 = 0, settled_at = ?
                WHERE id = ? AND status = 'active'
            `).run(nowIso, round.id);
            accrueLossCashbackTx(req.user.id, round.wallet, round.bet_cents);
            return db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
        });

        return res.json({
            outcome: 'bomb',
            status: 'lost',
            tileIndex,
            board: state.board, // Só revelado APÓS o término do jogo!
            user: serializeUser(freshUser, req.sessionRecord.csrfToken)
        });
    }

    // Caso 2: Gema segura!
    state.revealed.push(tileIndex);
    const safeTilesTotal = state.totalTiles - state.minesCount;
    const currentMultiplier = computeMinesMultiplier(state.totalTiles, state.minesCount, state.revealed.length);
    const currentPayoutCents = Math.floor(round.bet_cents * currentMultiplier);

    // Se descobriu TODAS as gemas seguras, faz cashout automático!
    if (state.revealed.length >= safeTilesTotal) {
        const freshUser = withTransaction(() => {
            db.prepare(`
                UPDATE game_rounds
                SET status = 'won', payout_cents = ?, multiplier_x100 = ?, state_json = ?, settled_at = ?
                WHERE id = ? AND status = 'active'
            `).run(currentPayoutCents, Math.round(currentMultiplier * 100), JSON.stringify(state), nowIso, round.id);

            creditWinTx({
                userId: req.user.id,
                wallet: round.wallet,
                payoutCents: currentPayoutCents,
                description: `Vitória Perfeita Minas Terrestres @ ${currentMultiplier.toFixed(2)}x`
            });

            return db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
        });

        return res.json({
            outcome: 'gem',
            status: 'won',
            tileIndex,
            revealed: state.revealed,
            currentMultiplier,
            payoutCents: currentPayoutCents,
            payoutEur: (currentPayoutCents / 100).toFixed(2),
            board: state.board,
            user: serializeUser(freshUser, req.sessionRecord.csrfToken)
        });
    }

    db.prepare('UPDATE game_rounds SET state_json = ?, multiplier_x100 = ? WHERE id = ?').run(
        JSON.stringify(state),
        Math.round(currentMultiplier * 100),
        round.id
    );

    const nextMultiplier = computeMinesMultiplier(state.totalTiles, state.minesCount, state.revealed.length + 1);
    const nextPayoutCents = Math.floor(round.bet_cents * nextMultiplier);

    return res.json({
        outcome: 'gem',
        status: 'active',
        tileIndex,
        revealedCount: state.revealed.length,
        currentMultiplier,
        currentPayoutEur: (currentPayoutCents / 100).toFixed(2),
        nextMultiplier,
        nextPayoutEur: (nextPayoutCents / 100).toFixed(2)
    });
});

router.post('/mines/cashout', requireAuth, (req, res) => {
    const roundUid = String(req.body?.roundUid || '').trim();
    const round = db.prepare('SELECT * FROM game_rounds WHERE round_uid = ? AND user_id = ?').get(roundUid, req.user.id);
    if (!round || round.game !== 'mines' || round.status !== 'active') {
        return res.status(400).json({ error: 'Nenhuma partida de Minas ativa para levantar.' });
    }

    const state = JSON.parse(round.state_json);
    if (state.revealed.length < 1) {
        return res.status(400).json({ error: 'Revele pelo menos 1 gema segura antes de efetuar levantamento!' });
    }

    const mult = computeMinesMultiplier(state.totalTiles, state.minesCount, state.revealed.length);
    const payoutCents = Math.floor(round.bet_cents * mult);
    const nowIso = new Date().toISOString();

    const freshUser = withTransaction(() => {
        const updated = db.prepare(`
            UPDATE game_rounds
            SET status = 'cashed_out', payout_cents = ?, multiplier_x100 = ?, settled_at = ?
            WHERE id = ? AND status = 'active'
        `).run(payoutCents, Math.round(mult * 100), nowIso, round.id);

        if (updated.changes === 0) {
            throw new Error('Ronda já liquidada.');
        }

        creditWinTx({
            userId: req.user.id,
            wallet: round.wallet,
            payoutCents,
            description: `Levantamento Minas Terrestres @ ${mult.toFixed(2)}x`
        });

        return db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    });

    return res.json({
        status: 'cashed_out',
        multiplier: mult,
        payoutCents,
        payoutEur: (payoutCents / 100).toFixed(2),
        board: state.board,
        user: serializeUser(freshUser, req.sessionRecord.csrfToken)
    });
});

// ============================================================================
// 3. GOLDEN SLOTS (3x3 • 5 LINHAS DE PAGAMENTO • PROVABLY FAIR)
// ============================================================================
const SLOT_SYMBOLS = [
    { id: 'DIAMOND', weight: 3, mult3: 25, label: 'Diamante Real' },
    { id: 'CROWN', weight: 6, mult3: 12, label: 'Coroa Sobrosa' },
    { id: 'SEVEN', weight: 10, mult3: 8, label: 'Sete Dourado' },
    { id: 'BAR', weight: 16, mult3: 5, label: 'Lingote Ouro' },
    { id: 'BELL', weight: 25, mult3: 3, label: 'Sino Real' },
    { id: 'CHERRY', weight: 40, mult3: 2, label: 'Cereja Rubi' }
];
const SLOT_TOTAL_WEIGHT = SLOT_SYMBOLS.reduce((acc, s) => acc + s.weight, 0);

const SLOT_PAYLINES = [
    { name: 'Linha Central', cells: [3, 4, 5] },
    { name: 'Linha Superior', cells: [0, 1, 2] },
    { name: 'Linha Inferior', cells: [6, 7, 8] },
    { name: 'Diagonal Principal', cells: [0, 4, 8] },
    { name: 'Diagonal Inversa', cells: [2, 4, 6] }
];

function pickSlotSymbol(floatVal) {
    let target = floatVal * SLOT_TOTAL_WEIGHT;
    for (const sym of SLOT_SYMBOLS) {
        if (target < sym.weight) return sym;
        target -= sym.weight;
    }
    return SLOT_SYMBOLS[SLOT_SYMBOLS.length - 1];
}

router.post('/slots/spin', requireAuth, requireNotSelfExcluded, (req, res) => {
    try {
        const wallet = validateWalletChoice(req, req.body?.wallet);
        const betCents = parseBetCents(req.body?.betEur);
        if (!betCents) {
            return res.status(400).json({ error: 'Valor de aposta inválido (mínimo €1.00, máximo €1.000.00).' });
        }

        const result = withTransaction(() => {
            const pf = debitBetTx({
                userId: req.user.id,
                wallet,
                game: 'slots',
                betCents,
                description: `Rotação Golden Slots (€${(betCents / 100).toFixed(2)})`
            });

            const floats = provablyFairFloats(pf.serverSeed, pf.clientSeed, pf.nonce, 9);
            const grid = floats.map((f) => pickSlotSymbol(f).id);

            let totalMultiplier = 0;
            const winningLines = [];

            for (const line of SLOT_PAYLINES) {
                const [a, b, c] = line.cells.map((idx) => grid[idx]);
                if (a === b && b === c) {
                    const symObj = SLOT_SYMBOLS.find((s) => s.id === a);
                    totalMultiplier += symObj.mult3;
                    winningLines.push({
                        name: line.name,
                        cells: line.cells,
                        symbol: a,
                        multiplier: symObj.mult3
                    });
                }
            }

            // Bónus de consolação: duas Cerejas Rubi na linha central devolvem 0.5x se não houver linha completa
            if (winningLines.length === 0) {
                const center = [grid[3], grid[4], grid[5]];
                const cherryCount = center.filter((s) => s === 'CHERRY').length;
                if (cherryCount === 2) {
                    totalMultiplier = 0.5;
                    winningLines.push({
                        name: 'Par Central Rubi',
                        cells: [3, 4, 5],
                        symbol: 'CHERRY',
                        multiplier: 0.5
                    });
                }
            }

            const payoutCents = Math.floor(betCents * totalMultiplier);
            const status = payoutCents > 0 ? 'won' : 'lost';
            const roundUid = 'sl_' + crypto.randomUUID().replace(/-/g, '');
            const nowIso = new Date().toISOString();

            db.prepare(`
                INSERT INTO game_rounds (
                    round_uid, user_id, wallet, game, bet_cents, payout_cents, multiplier_x100,
                    status, state_json, server_seed, server_seed_hash, client_seed, nonce, created_at, settled_at
                ) VALUES (?, ?, ?, 'slots', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                roundUid,
                req.user.id,
                wallet,
                betCents,
                payoutCents,
                Math.round(totalMultiplier * 100),
                status,
                JSON.stringify({ grid, winningLines }),
                pf.serverSeed,
                pf.serverSeedHash,
                pf.clientSeed,
                pf.nonce,
                nowIso,
                nowIso
            );

            if (payoutCents > 0) {
                creditWinTx({
                    userId: req.user.id,
                    wallet,
                    payoutCents,
                    description: `Prémio Golden Slots (${totalMultiplier.toFixed(2)}x)`
                });
            } else {
                accrueLossCashbackTx(req.user.id, wallet, betCents);
            }

            const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            return { roundUid, grid, winningLines, totalMultiplier, payoutCents, pf, user: freshUser };
        });

        return res.json({
            roundUid: result.roundUid,
            grid: result.grid,
            winningLines: result.winningLines,
            totalMultiplier: result.totalMultiplier,
            payoutCents: result.payoutCents,
            payoutEur: (result.payoutCents / 100).toFixed(2),
            provablyFair: {
                serverSeedHash: result.pf.serverSeedHash,
                clientSeed: result.pf.clientSeed,
                nonce: result.pf.nonce
            },
            user: serializeUser(result.user, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error('[SLOTS SPIN ERROR]', err);
        return res.status(500).json({ error: 'Erro ao girar Golden Slots.' });
    }
});

// ============================================================================
// 4. ROLETA ROYAL (EUROPEIA 0–36 • RTP 97.30% • MULTI-APOSTA)
// ============================================================================
const ROULETTE_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

function getRouletteColor(num) {
    if (num === 0) return 'green';
    return ROULETTE_RED.has(num) ? 'red' : 'black';
}

function evaluateRouletteBet(bet, winningNumber) {
    const color = getRouletteColor(winningNumber);
    switch (bet.type) {
        case 'straight':
            return bet.number === winningNumber ? 36 : 0;
        case 'red':
            return color === 'red' ? 2 : 0;
        case 'black':
            return color === 'black' ? 2 : 0;
        case 'even':
            return winningNumber !== 0 && winningNumber % 2 === 0 ? 2 : 0;
        case 'odd':
            return winningNumber % 2 === 1 ? 2 : 0;
        case 'low':
            return winningNumber >= 1 && winningNumber <= 18 ? 2 : 0;
        case 'high':
            return winningNumber >= 19 && winningNumber <= 36 ? 2 : 0;
        case 'dozen1':
            return winningNumber >= 1 && winningNumber <= 12 ? 3 : 0;
        case 'dozen2':
            return winningNumber >= 13 && winningNumber <= 24 ? 3 : 0;
        case 'dozen3':
            return winningNumber >= 25 && winningNumber <= 36 ? 3 : 0;
        default:
            return 0;
    }
}

router.post('/roulette/spin', requireAuth, requireNotSelfExcluded, (req, res) => {
    try {
        const wallet = validateWalletChoice(req, req.body?.wallet);
        const rawBets = req.body?.bets;
        if (!Array.isArray(rawBets) || rawBets.length === 0 || rawBets.length > 40) {
            return res.status(400).json({ error: 'Coloque entre 1 e 40 fichas na mesa da Roleta Royal.' });
        }

        const validTypes = new Set(['straight', 'red', 'black', 'even', 'odd', 'low', 'high', 'dozen1', 'dozen2', 'dozen3']);
        const normalizedBets = [];
        let totalBetCents = 0;

        for (const b of rawBets) {
            const type = String(b?.type || '');
            if (!validTypes.has(type)) {
                return res.status(400).json({ error: `Tipo de aposta inválido: ${type}` });
            }
            const amountCents = parseBetCents(b?.amountEur);
            if (!amountCents) {
                return res.status(400).json({ error: 'Cada aposta na mesa deve situar-se entre €1.00 e €1.000.00.' });
            }
            let number = null;
            if (type === 'straight') {
                number = parseInt(b?.number, 10);
                if (!Number.isInteger(number) || number < 0 || number > 36) {
                    return res.status(400).json({ error: 'Número pleno da roleta deve estar entre 0 e 36.' });
                }
            }
            normalizedBets.push({ type, number, amountCents });
            totalBetCents += amountCents;
        }

        if (totalBetCents > MAX_BET_CENTS) {
            return res.status(400).json({ error: 'Total apostado na ronda excede o limite máximo de €1.000.00.' });
        }

        const result = withTransaction(() => {
            const pf = debitBetTx({
                userId: req.user.id,
                wallet,
                game: 'roulette',
                betCents: totalBetCents,
                description: `Aposta Roleta Royal (€${(totalBetCents / 100).toFixed(2)})`
            });

            const [f] = provablyFairFloats(pf.serverSeed, pf.clientSeed, pf.nonce, 1);
            const winningNumber = Math.floor(f * 37);
            const winningColor = getRouletteColor(winningNumber);

            let payoutCents = 0;
            const evaluated = normalizedBets.map((bet) => {
                const mult = evaluateRouletteBet(bet, winningNumber);
                const winCents = bet.amountCents * mult;
                payoutCents += winCents;
                return { ...bet, multiplier: mult, winCents };
            });

            const totalMult = totalBetCents > 0 ? payoutCents / totalBetCents : 0;
            const status = payoutCents > 0 ? 'won' : 'lost';
            const roundUid = 'rl_' + crypto.randomUUID().replace(/-/g, '');
            const nowIso = new Date().toISOString();

            db.prepare(`
                INSERT INTO game_rounds (
                    round_uid, user_id, wallet, game, bet_cents, payout_cents, multiplier_x100,
                    status, state_json, server_seed, server_seed_hash, client_seed, nonce, created_at, settled_at
                ) VALUES (?, ?, ?, 'roulette', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                roundUid,
                req.user.id,
                wallet,
                totalBetCents,
                payoutCents,
                Math.round(totalMult * 100),
                status,
                JSON.stringify({ winningNumber, winningColor, bets: evaluated }),
                pf.serverSeed,
                pf.serverSeedHash,
                pf.clientSeed,
                pf.nonce,
                nowIso,
                nowIso
            );

            if (payoutCents > 0) {
                creditWinTx({
                    userId: req.user.id,
                    wallet,
                    payoutCents,
                    description: `Prémio Roleta Royal (Nº ${winningNumber} ${winningColor.toUpperCase()})`
                });
            } else if (totalBetCents > payoutCents) {
                accrueLossCashbackTx(req.user.id, wallet, totalBetCents);
            }

            const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            return { roundUid, winningNumber, winningColor, evaluated, totalBetCents, payoutCents, pf, user: freshUser };
        });

        return res.json({
            roundUid: result.roundUid,
            winningNumber: result.winningNumber,
            winningColor: result.winningColor,
            bets: result.evaluated,
            totalBetEur: (result.totalBetCents / 100).toFixed(2),
            payoutCents: result.payoutCents,
            payoutEur: (result.payoutCents / 100).toFixed(2),
            provablyFair: {
                serverSeedHash: result.pf.serverSeedHash,
                clientSeed: result.pf.clientSeed,
                nonce: result.pf.nonce
            },
            user: serializeUser(result.user, req.sessionRecord.csrfToken)
        });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message, code: err.code });
        console.error('[ROULETTE SPIN ERROR]', err);
        return res.status(500).json({ error: 'Erro ao girar a Roleta Royal.' });
    }
});

// ============================================================================
// 5. PROVABLY FAIR (ROTAÇÃO DE SEED & HISTÓRICO VERIFICÁVEL)
// ============================================================================
router.post('/provably-fair/rotate', requireAuth, (req, res) => {
    const activeCount = db.prepare(`
        SELECT COUNT(*) AS cnt FROM game_rounds WHERE user_id = ? AND status = 'active'
    `).get(req.user.id).cnt;

    if (activeCount > 0) {
        return res.status(409).json({ error: 'Termine primeiro as partidas em curso antes de rodar a semente criptográfica.' });
    }

    const customClientSeed = String(req.body?.clientSeed || '').trim();
    const newClientSeed = customClientSeed && /^[a-zA-Z0-9_-]{4,64}$/.test(customClientSeed)
        ? customClientSeed
        : crypto.randomBytes(12).toString('hex');

    const previousServerSeed = req.user.pf_server_seed;
    const previousServerSeedHash = req.user.pf_server_seed_hash;
    const previousClientSeed = req.user.pf_client_seed;
    const previousNonce = req.user.pf_nonce;

    const { serverSeed, serverSeedHash } = generateServerSeed();
    const nowIso = new Date().toISOString();

    db.prepare(`
        UPDATE users
        SET pf_server_seed = ?, pf_server_seed_hash = ?, pf_client_seed = ?, pf_nonce = 0, updated_at = ?
        WHERE id = ?
    `).run(serverSeed, serverSeedHash, newClientSeed, nowIso, req.user.id);

    logAudit({
        userId: req.user.id,
        eventType: 'PROVABLY_FAIR_SEED_ROTATED',
        severity: 'info',
        ip: getClientIp(req),
        userAgent: req.headers['user-agent']
    });

    const freshUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    return res.json({
        message: 'Semente Provably Fair rodada! A semente anterior do servidor foi revelada para auditoria.',
        revealedPreviousSeed: {
            serverSeed: previousServerSeed,
            serverSeedHash: previousServerSeedHash,
            clientSeed: previousClientSeed,
            finalNonce: previousNonce
        },
        user: serializeUser(freshUser, req.sessionRecord.csrfToken)
    });
});

router.get('/history', requireAuth, (req, res) => {
    const activeServerSeed = req.user.pf_server_seed;
    const rows = db.prepare(`
        SELECT round_uid, wallet, game, bet_cents, payout_cents, multiplier_x100,
               status, server_seed, server_seed_hash, client_seed, nonce, created_at, settled_at
        FROM game_rounds
        WHERE user_id = ? AND status != 'active'
        ORDER BY id DESC LIMIT 40
    `).all(req.user.id);

    // Ocultar server_seed em texto limpo enquanto essa semente ainda estiver ativa para futuros nonces!
    const rounds = rows.map((r) => ({
        roundUid: r.round_uid,
        wallet: r.wallet,
        game: r.game,
        betCents: r.bet_cents,
        payoutCents: r.payout_cents,
        multiplier: (r.multiplier_x100 / 100).toFixed(2),
        status: r.status,
        serverSeed: r.server_seed === activeServerSeed ? null : r.server_seed,
        serverSeedNote: r.server_seed === activeServerSeed ? 'Rode a semente na conta para revelar o segredo desta série' : 'Revelada',
        serverSeedHash: r.server_seed_hash,
        clientSeed: r.client_seed,
        nonce: r.nonce,
        createdAt: r.created_at
    }));

    return res.json({ rounds });
});

module.exports = { router };
