# Sobrosa Royal Casino

Plataforma completa de casino online **Server-Authoritative** desenvolvida em **Node.js + Express + SQLite Transacional (WAL)**, equipada com:

- **Autenticação Segura & Sessões `HttpOnly`**: Hashing `scrypt` com *timing-safe compare*, proteção anti-CSRF (`X-CSRF-Token` + `Origin`), bloqueio anti-brute-force e cabeçalhos `Helmet` (`CSP` estrita sem scripts inline + anti-clickjacking).
- **Verificação Obrigatória de Email**: Código numérico de 6 dígitos e link de confirmação via SMTP (`nodemailer`) ou caixa local de desenvolvimento.
- **Autenticação de 2 Fatores (2FA)**:
  - **App Autenticadora (TOTP RFC 6238)**: QR Code gerado 100% localmente no servidor, segredo encriptado em repouso (`AES-256-GCM`), proteção *anti-replay* e 8 códigos de recuperação de uso único.
  - **2FA por Email**: Código OTP enviado para o email verificado.
- **Pagamentos Reais & Carteira em Cêntimos (ACID)**:
  - Integração oficial **Stripe Checkout + Webhooks HMAC-SHA256** para **MB WAY**, **Multibanco** e **Cartão Visa/Mastercard** (com modo Sandbox automático em desenvolvimento).
  - Separação estrita entre **Carteira Real (€0,00 iniciais)** e **Carteira Demo (€1.000,00 isolados)**.
  - **Levantamentos SEPA (IBAN)** com validação algorítmica de NIF (Módulo 11) e IBAN (ISO 13616 Mod-97), *step-up* 2FA e aprovação no Painel Admin.
- **4 Jogos Server-Authoritative Provably Fair (`HMAC-SHA256`)**:
  - **Space Crash** (`Crashgame.html`)
  - **Minas Terrestres** (`MinasTerrestres.html`)
  - **Golden Slots 3x3** (`Slots.html`)
  - **Roleta Royal Europeia 0–36** (`Roleta.html`)
- **Jogo Responsável (+18)**: Verificação obrigatória de maioridade no registo, limite diário de depósito configurável e autoexclusão voluntária imediata.

## Como Executar

```bash
# 1. Instalar dependências
npm install

# 2. Copiar e configurar variáveis de ambiente (se ainda não existir .env)
cp .env.example .env

# 3. Executar a bateria de testes de cibersegurança e integração
npm test

# 4. Iniciar o servidor (http://localhost:3000)
npm start
```

## Documentação de Auditoria e Segurança

Consulte [RELATORIO_SEGURANCA_E_FALHAS.md](./RELATORIO_SEGURANCA_E_FALHAS.md) para a análise detalhada de todas as vulnerabilidades de cibersegurança e falhas operacionais corrigidas.
