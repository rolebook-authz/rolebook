; Base case: replacing the whole tree by its fixed value preserves its value. Unary step: replacing
; a fixed child (xt, xf) of "not" by its value (kt, kf) preserves the parent.
(set-logic QF_UF)
; Specification: the cell of the "not" table that is T, then the one that is F.
(define-fun not_t ((at Bool) (af Bool)) Bool af)
(define-fun not_f ((at Bool) (af Bool)) Bool at)
(declare-const xt Bool)
(declare-const xf Bool)
(declare-const kt Bool)
(declare-const kf Bool)
(assert (not (and xt xf)))
(assert (not (and kt kf)))
; Fixedness premise: on this arbitrary residual input the subtree returns its fixed value.
(assert (= xt kt))
(assert (= xf kf))
(check-sat)
(assert (not (and
  (= xt kt)
  (= xf kf)
  (= (not_t xt xf) (not_t kt kf))
  (= (not_f xt xf) (not_f kt kf)))))
(check-sat)
