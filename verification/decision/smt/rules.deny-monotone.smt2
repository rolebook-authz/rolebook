; Adding a matching deny gives EXPLICIT_DENY from every state, and no rule read later (isDeny3, wt,
; wf) turns that into ALLOWED.
(set-logic QF_UF)
(declare-const deny Bool)
(declare-const allow Bool)
(declare-const isDeny Bool)
(declare-const vt Bool)
(declare-const vf Bool)
(declare-const isDeny3 Bool)
(declare-const wt Bool)
(declare-const wf Bool)
; Execution: the decision a state stands for. ALLOWED is 10, EXPLICIT_DENY 01, NOT_GRANTED 00.
(define-fun out_t ((d Bool) (a Bool)) Bool (and a (not d)))
(define-fun out_f ((d Bool) (a Bool)) Bool d)
; Execution: append one eligible rule. A deny matches T or U, an allow only T.
(define-fun deny2 () Bool (or deny (and isDeny (not vf))))
(define-fun allow2 () Bool (or allow (and (not isDeny) vt)))
(define-fun deny3 () Bool (or deny2 (and isDeny3 (not wf))))
(define-fun allow3 () Bool (or allow2 (and (not isDeny3) wt)))
(assert (not (and vt vf)))
(assert (not (and wt wf)))
; The added rule is a matching deny.
(assert isDeny)
(assert (not vf))
(check-sat)
(assert (not (and
  (not (out_t deny2 allow2))
  (out_f deny2 allow2)
  (not (out_t deny3 allow3))
  (out_f deny3 allow3))))
(check-sat)
