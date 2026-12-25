; Replacing a fixed child (xt, xf) of "any" by its value (kt, kf) preserves the parent, on
; either side of any sibling (st, sf) and at any position of a longer list.
(set-logic QF_UF)
; Specification: the cells of the "any" table that are T, then those that are F.
(define-fun any_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bt) (and (not at) (not af) bt) (and at bf)
      (and at (not bt) (not bf)) (and at bt)))
(define-fun any_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and af bf))
(declare-const xt Bool)
(declare-const xf Bool)
(declare-const kt Bool)
(declare-const kf Bool)
(declare-const st Bool)
(declare-const sf Bool)
(declare-const stop Bool)
(declare-const seen Bool)
; Execution: the "any" loop reads the replaced child, then one later sibling, from any state.
(define-fun stop_after ((s Bool) (vt Bool) (vf Bool)) Bool (or s vt))
(define-fun seen_after ((s Bool) (u Bool) (vt Bool) (vf Bool)) Bool
  (or u (and (not s) (not vf) (not vt))))
(define-fun end_stop ((vt Bool) (vf Bool)) Bool (stop_after (stop_after stop vt vf) st sf))
(define-fun end_seen ((vt Bool) (vf Bool)) Bool
  (seen_after (stop_after stop vt vf) (seen_after stop seen vt vf) st sf))
(assert (not (and xt xf)))
(assert (not (and kt kf)))
(assert (not (and st sf)))
; Fixedness premise: on this arbitrary residual input the subtree returns its fixed value.
(assert (= xt kt))
(assert (= xf kf))
(check-sat)
(assert (not (and
  (= (any_t xt xf st sf) (any_t kt kf st sf))
  (= (any_f xt xf st sf) (any_f kt kf st sf))
  (= (any_t st sf xt xf) (any_t st sf kt kf))
  (= (any_f st sf xt xf) (any_f st sf kt kf))
  (= (end_stop xt xf) (end_stop kt kf))
  (= (end_seen xt xf) (end_seen kt kf)))))
(check-sat)
