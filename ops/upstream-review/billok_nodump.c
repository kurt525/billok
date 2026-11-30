/* BillOK: constructor runs before application code in every dynamic crypto process.
 * No global core_pattern or Apport changes. Failure terminates before reading secrets.
 */
#include <sys/prctl.h>
#include <unistd.h>

__attribute__((constructor))
static void billok_nodump(void)
{
    if (prctl(PR_SET_DUMPABLE, 0L, 0L, 0L, 0L) != 0 ||
        prctl(PR_GET_DUMPABLE, 0L, 0L, 0L, 0L) != 0)
        _exit(125);
}
