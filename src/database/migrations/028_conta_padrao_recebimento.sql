create table odonto.banco_formas_recebimento (
  empresa_id uuid not null,
  forma_pagamento odonto.paciente_forma_pagamento not null,
  banco_id uuid not null,
  primary key (empresa_id, forma_pagamento),
  foreign key (banco_id, empresa_id) references odonto.bancos(id, empresa_id) on delete cascade
);

create index on odonto.banco_formas_recebimento (banco_id, empresa_id);
