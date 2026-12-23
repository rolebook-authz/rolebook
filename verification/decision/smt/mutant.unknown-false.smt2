; Wrong on purpose: an "all" loop that finishes with an unknown child reports F instead of U.
; Only the finished value on the left side changes. A counterexample must exist.
(set-logic QF_UF)
(define-fun all_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and at bt))
(define-fun all_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bf) (and af (not bt) (not bf)) (and af bt)
      (and (not at) (not af) bf) (and at bf)))
(declare-const stop Bool)
(declare-const seen Bool)
(declare-const ct Bool)
(declare-const cf Bool)
(define-fun fin_t ((s Bool) (u Bool)) Bool (and (not s) (not u)))
(define-fun fin_f ((s Bool) (u Bool)) Bool s)
(define-fun mutant_fin_f ((s Bool) (u Bool)) Bool (or s u))
(define-fun stop2 () Bool (or stop cf))
(define-fun seen2 () Bool (or seen (and (not stop) (not cf) (not ct))))
(assert (not (and ct cf)))
(assert (not (and
  (= (fin_t stop2 seen2) (all_t (fin_t stop seen) (fin_f stop seen) ct cf))
  (= (mutant_fin_f stop2 seen2) (all_f (fin_t stop seen) (fin_f stop seen) ct cf)))))
(check-sat)
