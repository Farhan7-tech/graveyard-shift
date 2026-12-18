#!/usr/bin/env bash
# Graveyard Shift verifier job. Runs inside the isolated container: no network, read-only root file system,
# non-root user, everything it writes lives on the /work tmpfs.
#
#   job.sh <phase> [argument]
#
#   original <TestClassSimpleName> [method,method,...]
#                                    compile, then run only that test class three separate times with surefire;
#                                    when the three runs are clean, run each listed method on its own once more
#                                    (surefire -Dtest=Class#method, steps single-1, single-2, ...)
#   suite                            mvn verify plus the rat, checkstyle, pmd and spotbugs checks
#   pit <class,class,...>            PIT with the baseline settings for the given target classes
#   baseline                         PIT with the baseline settings for every configured class
#
# The source tree arrives as a tar on standard input. Every phase writes its logs and results to /work/out and
# finally streams exactly one tar of /work/out to standard output. All other output goes to standard error.
# Exit codes of the phase steps are stored in /work/out/status.json and are never hidden. The script itself
# exits 0 once the tar was delivered, 64 for a usage error and 70 when the job could not be set up.

set -u
# File descriptor 3 is the real standard output, kept for the final tar only.
exec 3>&1 1>&2

readonly OUT=/work/out
readonly SRC=/work/src
readonly M2=/work/m2
readonly TAIL_REPO=/opt/m2
readonly SEED_INFO=/opt/seed-info
readonly CONFIG=/opt/verifier/config.env
readonly TMP_DIR=/work/tmp

PHASE=""
STEPS=()
LAST_CODE=0

MVN=(mvn -o -B -ntp "-Dmaven.repo.local=${M2}" "-Dmaven.repo.local.tail=${TAIL_REPO}")

say() {
  printf '[job] %s\n' "$*"
}

now_ms() {
  date +%s%3N
}

# run_step <name> <logfile> <command...>: runs a command with its output in a log file and records its exit code.
run_step() {
  local name=$1 logfile=$2
  shift 2
  local started finished code
  started=$(now_ms)
  "$@" >"${logfile}" 2>&1 </dev/null
  code=$?
  finished=$(now_ms)
  STEPS+=("{\"name\":\"${name}\",\"exitCode\":${code},\"durationMs\":$((finished - started))}")
  say "step ${name} exited ${code}"
  tail -n 20 "${logfile}"
  LAST_CODE=${code}
}

write_status() {
  local joined="" step
  for step in ${STEPS[@]+"${STEPS[@]}"}; do
    if [[ -n "${joined}" ]]; then
      joined="${joined},"
    fi
    joined="${joined}${step}"
  done
  printf '{"phase":"%s","steps":[%s]}\n' "${PHASE}" "${joined}" >"${OUT}/status.json"
}

# Streams the one result tar. ustar keeps every name short and avoids extension headers.
deliver() {
  write_status
  tar --format=ustar -cf - -C "${OUT}" . >&3
}

collect_reports() {
  local destination=$1
  mkdir -p "${destination}"
  if [[ -d "${SRC}/target/surefire-reports" ]]; then
    find "${SRC}/target/surefire-reports" -maxdepth 1 -name 'TEST-*.xml' -exec cp {} "${destination}/" \;
  fi
}

valid_class_name() {
  local candidate=$1
  local pattern='^[A-Za-z_][A-Za-z0-9_]*$'
  [[ ${candidate} =~ ${pattern} ]]
}

valid_class_patterns() {
  local candidate=$1
  local pattern='^[A-Za-z0-9_.$*]+(,[A-Za-z0-9_.$*]+)*$'
  [[ ${candidate} =~ ${pattern} ]]
}

valid_method_list() {
  local candidate=$1
  local pattern='^[A-Za-z_][A-Za-z0-9_]*(,[A-Za-z_][A-Za-z0-9_]*)*$'
  [[ ${candidate} =~ ${pattern} ]]
}

# Each listed method runs alone, in the same container: a test that only passes after another one (shared state,
# an order dependence) fails here. Skipped when a normal run already failed, because that is a rejection anyway.
run_single_methods() {
  local class_name=$1 methods=$2 method
  local index=0
  local method_list=()
  IFS=',' read -r -a method_list <<<"${methods}"
  for method in "${method_list[@]}"; do
    index=$((index + 1))
    rm -rf "${SRC}/target/surefire-reports"
    run_step "single-${index}" "${OUT}/logs/single-${index}.log" "${MVN[@]}" test "-Dtest=${class_name}#${method}"
    collect_reports "${OUT}/single-${index}"
  done
}

phase_original() {
  local class_name=$1 methods=${2:-} i failed=0
  run_step compile "${OUT}/logs/compile.log" "${MVN[@]}" test-compile
  if [[ "${LAST_CODE}" -ne 0 ]]; then
    return 0
  fi
  for i in 1 2 3; do
    rm -rf "${SRC}/target/surefire-reports"
    run_step "surefire-${i}" "${OUT}/logs/surefire-${i}.log" "${MVN[@]}" test "-Dtest=${class_name}"
    if [[ "${LAST_CODE}" -ne 0 ]]; then
      failed=1
    fi
    collect_reports "${OUT}/original-${i}"
  done
  if [[ -n "${methods}" && "${failed}" -eq 0 ]]; then
    run_single_methods "${class_name}" "${methods}"
  fi
}

phase_suite() {
  run_step verify "${OUT}/logs/verify.log" "${MVN[@]}" clean verify apache-rat:check checkstyle:check pmd:check \
    spotbugs:check -Dmaven.javadoc.skip=true
  collect_reports "${OUT}/suite"
}

run_pit() {
  local classes=$1
  local report_dir="${OUT}/pit" dependencies pit_path class_path
  mkdir -p "${report_dir}"
  dependencies=$(tr -d '\n' <"${TAIL_REPO}/test.cp" | tr ':' ',')
  pit_path=$(tr -d '\n' <"${SEED_INFO}/pit-classpath.txt")
  class_path="${SRC}/target/classes,${SRC}/target/test-classes,${dependencies},$(printf '%s' "${pit_path}" | tr ':' ',')"
  run_step pit "${OUT}/logs/pit.log" java "-Djava.io.tmpdir=${TMP_DIR}" -classpath "${pit_path}" \
    org.pitest.mutationtest.commandline.MutationCoverageReport \
    --reportDir "${report_dir}" \
    --targetClasses "${classes}" \
    --targetTests "${TARGET_TESTS}" \
    --sourceDirs "${SRC}/src/main/java" \
    --classPath "${class_path}" \
    --mutators "${MUTATORS}" \
    --outputFormats XML \
    --threads "${THREADS}" \
    "--fullMutationMatrix=${FULL_MUTATION_MATRIX}" \
    --timestampedReports=false \
    --testPlugin junit5 \
    --jvmArgs "-Djava.io.tmpdir=${TMP_DIR}"
}

phase_pit() {
  local classes=$1
  run_step compile "${OUT}/logs/compile.log" "${MVN[@]}" test-compile
  if [[ "${LAST_CODE}" -ne 0 ]]; then
    return 0
  fi
  run_pit "${classes}"
}

usage() {
  say "usage: job.sh original <TestClassSimpleName> [method,method,...] | suite | pit <class,class,...> | baseline"
  exit 64
}

if [[ $# -lt 1 ]]; then
  usage
fi
PHASE=$1
shift

# Check the arguments before anything is extracted or run.
case "${PHASE}" in
  original) [[ $# -ge 1 && $# -le 2 ]] && valid_class_name "$1" && { [[ $# -eq 1 ]] || valid_method_list "$2"; } || usage ;;
  pit) [[ $# -eq 1 ]] && valid_class_patterns "$1" || usage ;;
  suite | baseline) [[ $# -eq 0 ]] || usage ;;
  *) usage ;;
esac

if ! mkdir -p "${OUT}/logs" "${SRC}" "${M2}" "${TMP_DIR}"; then
  say "cannot create the work directories"
  exit 70
fi
# shellcheck source=/dev/null
if ! . "${CONFIG}"; then
  say "cannot read ${CONFIG}"
  exit 70
fi

say "phase ${PHASE}: extracting the source tree from standard input"
if ! tar -x -f - -C "${SRC}" --no-same-owner </dev/stdin; then
  say "cannot extract the source tar"
  exit 70
fi
cd "${SRC}" || exit 70

case "${PHASE}" in
  original) phase_original "$@" ;;
  suite) phase_suite ;;
  pit) phase_pit "$1" ;;
  baseline) phase_pit "${TARGET_CLASSES}" ;;
  *) usage ;;
esac

deliver
exit $?
