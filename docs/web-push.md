# Web Push do portal

Gere um par VAPID uma vez por ambiente, no diretório do backend:

```powershell
npm exec -- web-push generate-vapid-keys --json
```

Configure o par em `VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY` e informe um contato
válido da operação em `VAPID_SUBJECT` (por exemplo `mailto:suporte@sua-clinica.com.br`).
Guarde a chave privada somente nos segredos do backend. Não troque o par a cada
deploy: as inscrições existentes estão vinculadas à chave pública.

O backend também aceita o conjunto `PUSH_VAPID_PUBLIC_KEY`,
`PUSH_VAPID_PRIVATE_KEY` e `PUSH_VAPID_SUBJECT`. Use os três nomes de
um mesmo conjunto; os formatos não são misturados.

As notificações dependem de HTTPS e do worker de lembretes iniciado pelo
`npm start`. No ambiente hospedado, garanta que o worker rode mesmo quando
não houver requisições ao portal. O servidor não usa a configuração de
Analytics do Firebase como credencial de Web Push.

Abra o portal publicado e toque em **Ativar avisos**. No iPhone ou iPad
(16.4 ou superior), adicione o portal à Tela de Início e abra-o pelo ícone
antes de ativar. Em Android, use um navegador compatível com Web Push.
Confirme inscrição e entrega com um usuário e um agendamento de teste, sem
disparar avisos para pacientes reais.
