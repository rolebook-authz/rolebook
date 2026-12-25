; No accumulated state, before or after a rule, stands for two decisions at once.
(set-logic QF_UF)
(declare-const deny Bool)
(declare-const allow Bool)
(declare-const isDeny Bool)
(declare-const vt Bool)
(declare-const vf Bool)
; Execution: the decision a state stands for. ALLOWED is 10, EXPLICIT_DENY 01, NOT_GRANTED 00.
(define-fun out_t ((d Bool) (a Bool)) Bool (and a (not d)))
(define-fun out_f ((d Bool) (a Bool)) Bool d)
; Execution: append one eligible rule. A deny matches T or U, an allow only T.
(define-fun deny2 () Bool (or deny (and isDeny (not vf))))
(define-fun allow2 () Bool (or allow (and (not isDeny) vt)))
(assert (not (and vt vf)))
(check-sat)
(assert (not (and
  (not (and (out_t deny allow) (out_f deny allow)))
  (not (and (out_t deny2 allow2) (out_f deny2 allow2))))))
(check-sat)
