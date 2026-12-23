; Core's one-child "not" returns the cell of the "not" table.
; The child never stops the loop. An unknown child gives unknown, any other child is negated.
(set-logic QF_UF)
; Specification: the cell of the "not" table that is T, then the one that is F.
(define-fun not_t ((at Bool) (af Bool)) Bool af)
(define-fun not_f ((at Bool) (af Bool)) Bool at)
(declare-const ct Bool)
(declare-const cf Bool)
; Execution: the seen-unknown bit after the only child, then the returned value.
(define-fun seen () Bool (and (not ct) (not cf)))
(define-fun ret_t () Bool (ite seen false (not ct)))
(define-fun ret_f () Bool (ite seen false ct))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= ret_t (not_t ct cf))
  (= ret_f (not_f ct cf)))))
(check-sat)
